'use strict';

/**
 * In-Process Hydraulic <-> WorkshopOne Integration Bridge.
 *
 * Provides zero-hop cross-database queries between `data/hydraulic.db` and
 * `data/workshopone_merged.db` inside the unified :1949 Node process:
 *   1. Canonical Machine <-> WorkshopOne Asset matching (strips M- prefix,
 *      checks code_norm, registration, ec_code, asset_aliases; never creates
 *      bogus fleet vehicles for shop/standby hoses).
 *   2. Bidirectional WorkshopOne Job Card <-> Hydraulic Bench Job & Invoice links.
 *   3. Finance Double-Count Reconciliation Queue (INCLUDE_OUR_COST / INCLUDE_BILLED
 *      / EXCLUDE_DUPLICATE / SHOP_OVERHEAD) & Verified Vehicle P&L roll-up.
 *   4. Master Cockpit executive KPIs, RBAC-scoped Labour Bill nav badges, and
 *      Ctrl+K cross-system global search.
 */

const express = require('express');
const hConn = require('./db');
const w1Db = require('../db');
const { hasCap } = require('../lib/auth');
const audit = require('../lib/audit');
const emitter = require('../lib/emitter');
const jobstate = require('../lib/jobstate');
const money = require('./lib/money');
const isPg = () => require('../db/adapter').clientName === 'postgres';

const SHOP_OVERHEAD_RE = /standby|grease|lathshop|press\s*mach|tractor\s*hose|service\s*truck|service\s*bay\s*grease/i;
const VALID_COST_STATUSES = new Set([
  'PENDING_REVIEW',
  'INCLUDE_OUR_COST',
  'INCLUDE_BILLED',
  'EXCLUDE_DUPLICATE',
  'SHOP_OVERHEAD',
]);

function normCode(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hasCol(db, table, col) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  } catch (_) {
    return false;
  }
}

function loadW1AssetIndex() {
  const assets = w1Db.all(
    'SELECT id, code, code_norm, registration, ec_code, brand, type, status FROM assets'
  );
  const byId = new Map();
  const byNorm = new Map();
  for (const a of assets) {
    byId.set(a.id, a);
    for (const raw of [a.code_norm, normCode(a.code), normCode(a.registration), normCode(a.ec_code)]) {
      if (raw && !byNorm.has(raw)) byNorm.set(raw, a);
    }
  }
  const byAlias = new Map();
  try {
    const aliases = w1Db.all('SELECT raw_norm, asset_id FROM asset_aliases WHERE asset_id IS NOT NULL');
    for (const al of aliases) {
      if (al.raw_norm && byId.has(al.asset_id) && !byAlias.has(al.raw_norm)) {
        byAlias.set(al.raw_norm, byId.get(al.asset_id));
      }
    }
  } catch (_) {}
  return { assets, byId, byNorm, byAlias };
}

function findOverlapsForAssetMonths(assetId, months) {
  if (!assetId || !months || !months.length) return [];
  try {
    const marks = months.map(() => '?').join(',');
    const wJobs = w1Db.all(`
      SELECT id, job_no, status, description, COALESCE(total_cost, 0) AS total_cost,
             substr(COALESCE(completed_at, started_at, created_at), 1, 10) AS ref_date
        FROM job_cards
       WHERE asset_id = ?
         AND substr(COALESCE(completed_at, started_at, created_at), 1, 7) IN (${marks})
         AND (LOWER(COALESCE(description, '')) LIKE '%hydraulic%' OR LOWER(COALESCE(description, '')) LIKE '%hose%')
       LIMIT 20
    `, assetId, ...months);
    const wIssues = w1Db.all(`
      SELECT id, min_no, description, ROUND(qty * COALESCE(unit_price, 0), 2) AS total_cost,
             substr(issue_date, 1, 10) AS ref_date
        FROM issues
       WHERE asset_id = ?
         AND COALESCE(voided, 0) = 0
         AND substr(issue_date, 1, 7) IN (${marks})
         AND (LOWER(COALESCE(description, '')) LIKE '%hydraulic%' OR LOWER(COALESCE(description, '')) LIKE '%hose%')
       LIMIT 20
    `, assetId, ...months);
    return [
      ...wJobs.map((j) => ({
        source: 'job_card',
        id: j.id,
        ref: j.job_no || `Job #${j.id}`,
        status: j.status,
        date: j.ref_date,
        description: j.description,
        amount: Number(j.total_cost || 0),
      })),
      ...wIssues.map((i) => ({
        source: 'store_issue',
        id: i.id,
        ref: i.min_no || `Issue #${i.id}`,
        date: i.ref_date,
        description: i.description,
        amount: Number(i.total_cost || 0),
      })),
    ];
  } catch (_) {
    return [];
  }
}

/**
 * Resolve unlinked Hydraulic Machines against WorkshopOne's canonical asset registry.
 * Preserves existing manual links; never creates new WorkshopOne assets.
 */
function autoSyncMachineLinks({ dryRun = false, actor = 'system-auto' } = {}) {
  const hdb = hConn._db;
  if (!hasCol(hdb, 'Machines', 'W1AssetID')) {
    return { skipped: true, reason: 'Migration 0019 not yet applied' };
  }

  const { byNorm, byAlias } = loadW1AssetIndex();
  const machines = hdb.prepare(`
    SELECT m.MachineID, m.Code, m.Name, m.Kind, m.W1AssetID, m.LinkStatus, c.Kind AS CustomerKind
      FROM Machines m
      LEFT JOIN Customers c ON c.CustomerID = m.CustomerID
  `).all();

  const upd = hdb.prepare(`
    UPDATE Machines
       SET W1AssetID = ?, LinkStatus = ?, LinkedAt = datetime('now','localtime'), LinkedBy = ?
     WHERE MachineID = ?
  `);

  const stats = { total: machines.length, autoMatched: 0, shopOverhead: 0, preserved: 0, unmatched: 0 };

  const applyTx = hdb.transaction(() => {
    for (const m of machines) {
      if (m.LinkStatus === 'manual' || (m.W1AssetID && m.LinkStatus === 'auto')) {
        stats.preserved++;
        continue;
      }
      if (m.CustomerKind === 'external') {
        if (!dryRun && m.LinkStatus !== 'external') {
          upd.run(null, 'external', actor, m.MachineID);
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
        if (!dryRun) upd.run(hit.id, 'auto', actor, m.MachineID);
      } else if (SHOP_OVERHEAD_RE.test(`${m.Name || ''} ${m.Code || ''}`)) {
        stats.shopOverhead++;
        if (!dryRun) upd.run(null, 'shop_overhead', actor, m.MachineID);
      } else {
        stats.unmatched++;
      }
    }
  });

  applyTx();
  return stats;
}

/**
 * Find or create a Hydraulic internal Machine record linked to an existing
 * WorkshopOne asset (never creates anything in WorkshopOne).
 */
function ensureHydraulicMachineForAsset(w1AssetId, actor = 'system') {
  const aid = Number(w1AssetId);
  if (!Number.isFinite(aid) || aid <= 0) {
    const e = new Error('Valid w1AssetId is required');
    e.httpStatus = 400;
    throw e;
  }
  const asset = w1Db.get('SELECT id, code, registration, ec_code, brand, type FROM assets WHERE id = ?', aid);
  if (!asset) {
    const e = new Error('WorkshopOne asset not found');
    e.httpStatus = 404;
    throw e;
  }
  const hdb = hConn._db;
  const existing = hdb.prepare('SELECT * FROM Machines WHERE W1AssetID = ? ORDER BY MachineID ASC LIMIT 1').get(aid);
  if (existing) return { machine: existing, created: false, asset };

  // Also check by code/name in case an unlinked Hydraulic machine already matches
  const mCode = `M-${asset.code}`;
  const byName = hdb.prepare('SELECT * FROM Machines WHERE UPPER(Code) = UPPER(?) OR UPPER(Name) = UPPER(?) LIMIT 1').get(mCode, asset.code);
  if (byName) {
    hdb.prepare(`
      UPDATE Machines SET W1AssetID = ?, LinkStatus = 'auto', LinkedAt = datetime('now','localtime'), LinkedBy = ?
       WHERE MachineID = ?
    `).run(aid, actor, byName.MachineID);
    const updated = hdb.prepare('SELECT * FROM Machines WHERE MachineID = ?').get(byName.MachineID);
    return { machine: updated, created: false, asset };
  }

  const cust = hdb.prepare("SELECT CustomerID FROM Customers WHERE Kind = 'internal' ORDER BY CustomerID ASC LIMIT 1").get();
  const internalCustId = cust
    ? cust.CustomerID
    : Number(hdb.prepare("INSERT INTO Customers (Name, Kind, Active, CreatedAt, UpdatedAt) VALUES ('Internal / Own Fleet', 'internal', 1, datetime('now','localtime'), datetime('now','localtime'))").run().lastInsertRowid);

  const info = hdb.prepare(`
    INSERT INTO Machines (Code, Name, Kind, CustomerID, Active, W1AssetID, LinkStatus, LinkedAt, LinkedBy, CreatedAt, UpdatedAt)
    VALUES (?, ?, 'internal', ?, 1, ?, 'auto', datetime('now','localtime'), ?, datetime('now','localtime'), datetime('now','localtime'))
  `).run(mCode, asset.code, internalCustId, aid, actor);

  const created = hdb.prepare('SELECT * FROM Machines WHERE MachineID = ?').get(info.lastInsertRowid);
  return { machine: created, created: true, asset };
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

function getMachineLinksReport() {
  const hdb = hConn._db;
  const hasLinks = hasCol(hdb, 'Machines', 'W1AssetID');
  const { byId } = loadW1AssetIndex();
  const rows = hdb.prepare(`
    SELECT m.MachineID, m.Code, m.Name, m.Kind, m.Active,
           ${hasLinks ? 'm.W1AssetID, m.LinkStatus, m.LinkedAt, m.LinkedBy,' : "NULL AS W1AssetID, 'unmatched' AS LinkStatus, NULL AS LinkedAt, NULL AS LinkedBy,"}
           c.Name AS CustomerName, c.Kind AS CustomerKind,
           (SELECT COUNT(*) FROM Invoices i WHERE i.MachineID = m.MachineID AND UPPER(i.Status) = 'FINALIZED') AS FinalizedInvoices,
           (SELECT ROUND(COALESCE(SUM(i.GrandTotal), 0), 2) FROM Invoices i WHERE i.MachineID = m.MachineID AND UPPER(i.Status) = 'FINALIZED') AS FinalizedTotal
      FROM Machines m
      LEFT JOIN Customers c ON c.CustomerID = m.CustomerID
     ORDER BY m.MachineID ASC
  `).all();

  const items = rows.map((r) => {
    const asset = r.W1AssetID ? byId.get(r.W1AssetID) : null;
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

  return { summary, machines: items };
}

/**
 * Bidirectional Job Card helper: returns linked Hydraulic Invoices, Hydraulic
 * Bench Jobs, and unlinked same-vehicle candidate bills for a WorkshopOne Job Card.
 */
function getHydraulicWorkForJobCard(w1JobCardId, { assetId = null, refDateFrom = null, refDateTo = null } = {}) {
  const jid = Number(w1JobCardId);
  const hdb = hConn._db;
  const empty = {
    linkedInvoices: [],
    linkedBenchJobs: [],
    candidateUnlinkedInvoices: [],
    machine: null,
    totals: { linkedCount: 0, billedTotal: 0, ourCostTotal: 0, outsideMarketTotal: 0, marketSavings: 0 },
  };
  if (!Number.isFinite(jid) || jid <= 0 || !hasCol(hdb, 'Invoices', 'W1JobCardID')) return empty;

  const hasRecon = hasCol(hdb, 'Invoices', 'W1CostStatus');
  const reconCols = hasRecon
    ? 'i.W1CostStatus, i.W1CostBasisAmount, i.W1CostReviewedBy, i.W1CostReviewNote,'
    : "'PENDING_REVIEW' AS W1CostStatus, NULL AS W1CostBasisAmount, NULL AS W1CostReviewedBy, NULL AS W1CostReviewNote,";

  const linkedInvoices = hdb.prepare(`
    SELECT i.InvoiceID, i.InvoiceNo, substr(i.InvoiceDate, 1, 10) AS InvoiceDate,
           i.BilledToName, i.GrandTotal, i.Status, i.IsInternal, i.W1JobCardID,
           ${reconCols}
           m.MachineID, m.Code AS MachineCode, m.Name AS MachineName,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OurCostTotal,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.MarketBillRate, ii.Rate, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OutsideMarketTotal,
           (SELECT COUNT(*) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID) AS LineCount
      FROM Invoices i
      LEFT JOIN Machines m ON m.MachineID = i.MachineID
     WHERE i.W1JobCardID = ?
       AND UPPER(COALESCE(i.Status, '')) != 'CANCELLED'
     ORDER BY i.InvoiceDate DESC, i.InvoiceID DESC
  `).all(jid);

  const linkedBenchJobs = hasCol(hdb, 'JobCards', 'W1JobCardID')
    ? hdb.prepare(`
        SELECT j.JobID, j.JobNo, j.Status, j.Priority, j.Description, j.HoseSpec,
               substr(j.ReceivedAt, 1, 10) AS ReceivedAt, substr(j.CompletedAt, 1, 10) AS CompletedAt,
               j.InvoiceID, inv.InvoiceNo, m.Name AS MachineName,
               ROUND(COALESCE((SELECT SUM(Qty * Rate) FROM JobCardItems x WHERE x.JobID = j.JobID), 0), 2) AS EstimatedTotal
          FROM JobCards j
          LEFT JOIN Invoices inv ON inv.InvoiceID = j.InvoiceID
          LEFT JOIN Machines m ON m.MachineID = j.MachineID
         WHERE j.W1JobCardID = ?
         ORDER BY j.JobID DESC
      `).all(jid)
    : [];

  let machine = null;
  let candidateUnlinkedInvoices = [];
  const aid = Number(assetId);
  if (Number.isFinite(aid) && aid > 0 && hasCol(hdb, 'Machines', 'W1AssetID')) {
    machine = hdb.prepare('SELECT MachineID, Code, Name, W1AssetID, LinkStatus FROM Machines WHERE W1AssetID = ? ORDER BY MachineID ASC LIMIT 1').get(aid) || null;
    const fromD = refDateFrom ? String(refDateFrom).slice(0, 10) : null;
    const toD = refDateTo ? String(refDateTo).slice(0, 10) : new Date().toISOString().slice(0, 10);
    if (fromD && /^\d{4}-\d{2}-\d{2}$/.test(fromD)) {
      candidateUnlinkedInvoices = hdb.prepare(`
        SELECT i.InvoiceID, i.InvoiceNo, substr(i.InvoiceDate, 1, 10) AS InvoiceDate,
               i.BilledToName, i.GrandTotal, i.Status,
               ${reconCols}
               ROUND(COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OurCostTotal
          FROM Invoices i
          JOIN Machines m ON m.MachineID = i.MachineID
         WHERE m.W1AssetID = ?
           AND COALESCE(i.IsInternal, 0) = 1
           AND UPPER(i.Status) = 'FINALIZED'
           AND i.W1JobCardID IS NULL
           AND date(substr(i.InvoiceDate, 1, 10)) BETWEEN date(?, '-14 days') AND date(?, '+14 days')
         ORDER BY i.InvoiceDate DESC, i.InvoiceID DESC
         LIMIT 15
      `).all(aid, fromD, toD);
    }
  }

  const billedTotal = money.round2(linkedInvoices.reduce((s, r) => s + Number(r.GrandTotal || 0), 0));
  const ourCostTotal = money.round2(linkedInvoices.reduce((s, r) => s + Number(r.OurCostTotal || 0), 0));
  const outsideMarketTotal = money.round2(linkedInvoices.reduce((s, r) => s + Number(r.OutsideMarketTotal || 0), 0));
  const marketSavings = money.round2(Math.max(0, outsideMarketTotal - billedTotal));

  return {
    linkedInvoices,
    linkedBenchJobs,
    candidateUnlinkedInvoices,
    machine,
    totals: {
      linkedCount: linkedInvoices.length,
      benchJobCount: linkedBenchJobs.length,
      billedTotal,
      ourCostTotal,
      outsideMarketTotal,
      marketSavings,
    },
  };
}

/**
 * Fetch finalized internal Hydraulic hose repair invoices mapped to a specific
 * WorkshopOne asset (for Asset 360 and Single-Vehicle Final Costing).
 * Computes both total internal hose work AND Finance-verified P&L amount
 * (`W1CostStatus IN ('INCLUDE_OUR_COST', 'INCLUDE_BILLED')`).
 */
function getInternalCostsForAsset(w1AssetId, { month = null } = {}) {
  const assetId = Number(w1AssetId);
  const empty = {
    count: 0,
    total: 0,
    our_cost_total: 0,
    outside_market_total: 0,
    market_savings: 0,
    verified_count: 0,
    verified_total: 0,
    pending_count: 0,
    pending_total: 0,
    excluded_count: 0,
    excluded_total: 0,
    included_in_total_repair_cost: false,
    double_count_warning: false,
    potential_overlaps: [],
    invoices: [],
  };
  if (!Number.isFinite(assetId) || assetId <= 0) return empty;
  const hdb = hConn._db;
  if (!hasCol(hdb, 'Machines', 'W1AssetID')) return empty;

  const hasRecon = hasCol(hdb, 'Invoices', 'W1CostStatus');
  const reconCols = hasRecon
    ? 'i.W1CostStatus, i.W1CostBasisAmount, i.W1CostReviewedBy, i.W1CostReviewedAt, i.W1CostReviewNote,'
    : "'PENDING_REVIEW' AS W1CostStatus, NULL AS W1CostBasisAmount, NULL AS W1CostReviewedBy, NULL AS W1CostReviewedAt, NULL AS W1CostReviewNote,";

  const params = [assetId];
  let monthSql = '';
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    monthSql = ' AND substr(i.InvoiceDate, 1, 7) = ?';
    params.push(month);
  }

  const rawInvoices = hdb.prepare(`
    SELECT i.InvoiceID, i.InvoiceNo, substr(i.InvoiceDate, 1, 10) AS InvoiceDate,
           i.BilledToName, i.SubTotal, i.GrandTotal, i.Status, i.W1JobCardID,
           ${reconCols}
           m.MachineID, m.Code AS MachineCode, m.Name AS MachineName,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OurCostTotal,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.MarketBillRate, ii.Rate, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OutsideMarketTotal,
           (SELECT COUNT(*) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID) AS LineCount
      FROM Invoices i
      JOIN Machines m ON m.MachineID = i.MachineID
     WHERE m.W1AssetID = ?
       AND COALESCE(i.IsInternal, 0) = 1
       AND UPPER(i.Status) = 'FINALIZED'
       ${monthSql}
     ORDER BY i.InvoiceDate DESC, i.InvoiceID DESC
  `).all(...params);

  // Enrich with linked WorkshopOne Job No when W1JobCardID is set
  const jobIds = [...new Set(rawInvoices.map((r) => r.W1JobCardID).filter(Boolean))];
  const jobNoById = new Map();
  if (jobIds.length) {
    try {
      const marks = jobIds.map(() => '?').join(',');
      for (const jr of w1Db.all(`SELECT id, job_no, status FROM job_cards WHERE id IN (${marks})`, ...jobIds)) {
        jobNoById.set(jr.id, jr);
      }
    } catch (_) {}
  }

  const invoices = rawInvoices.map((r) => {
    const jInfo = r.W1JobCardID ? jobNoById.get(r.W1JobCardID) : null;
    return {
      ...r,
      w1JobNo: jInfo ? jInfo.job_no : null,
      w1JobStatus: jInfo ? jInfo.status : null,
    };
  });

  const total = money.round2(invoices.reduce((s, r) => s + Number(r.GrandTotal || 0), 0));
  const ourCostTotal = money.round2(invoices.reduce((s, r) => s + Number(r.OurCostTotal || 0), 0));
  const outsideMarketTotal = money.round2(invoices.reduce((s, r) => s + Number(r.OutsideMarketTotal || 0), 0));
  const marketSavings = money.round2(Math.max(0, outsideMarketTotal - total));

  let verifiedCount = 0;
  let verifiedTotal = 0;
  let pendingCount = 0;
  let pendingTotal = 0;
  let excludedCount = 0;
  let excludedTotal = 0;

  for (const r of invoices) {
    const st = r.W1CostStatus || 'PENDING_REVIEW';
    if (st === 'INCLUDE_OUR_COST' || st === 'INCLUDE_BILLED') {
      verifiedCount++;
      const amt = r.W1CostBasisAmount != null
        ? Number(r.W1CostBasisAmount)
        : (st === 'INCLUDE_OUR_COST' ? (Number(r.OurCostTotal) > 0 ? Number(r.OurCostTotal) : Number(r.GrandTotal || 0)) : Number(r.GrandTotal || 0));
      verifiedTotal += amt;
    } else if (st === 'EXCLUDE_DUPLICATE' || st === 'SHOP_OVERHEAD') {
      excludedCount++;
      excludedTotal += Number(r.GrandTotal || 0);
    } else {
      pendingCount++;
      pendingTotal += Number(r.GrandTotal || 0);
    }
  }

  const months = [...new Set(invoices.map((i) => String(i.InvoiceDate || '').slice(0, 7)).filter(Boolean))];
  const potentialOverlaps = findOverlapsForAssetMonths(assetId, months);

  return {
    count: invoices.length,
    total,
    our_cost_total: ourCostTotal,
    outside_market_total: outsideMarketTotal,
    market_savings: marketSavings,
    verified_count: verifiedCount,
    verified_total: money.round2(verifiedTotal),
    pending_count: pendingCount,
    pending_total: money.round2(pendingTotal),
    excluded_count: excludedCount,
    excluded_total: money.round2(excludedTotal),
    included_in_total_repair_cost: verifiedCount > 0,
    double_count_warning: pendingCount > 0 && potentialOverlaps.length > 0,
    potential_overlaps: potentialOverlaps,
    invoices,
  };
}

/**
 * Bulk fleet-wide map of finalized internal Hydraulic costs for a given YYYY-MM month
 * (or lifetime when `month` is null, e.g., Cost Teardown).
 * Returns Map<w1AssetId, { count, billed_total, verified_count, verified_total, pending_count, pending_total, excluded_count }>.
 */
function getFleetHydraulicCostMap(month = null, opts = {}) {
  const map = new Map();
  const hdb = hConn._db;
  if (!hasCol(hdb, 'Machines', 'W1AssetID')) return map;

  const hasRecon = hasCol(hdb, 'Invoices', 'W1CostStatus');
  const hasSuperseded = hasCol(hdb, 'Invoices', 'SupersededBy');
  const hasW1Project = hasCol(hdb, 'Invoices', 'W1ProjectID');
  const params = [];
  let extraSql = '';
  if (hasSuperseded) extraSql += ' AND i.SupersededBy IS NULL';
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    extraSql += ' AND substr(i.InvoiceDate, 1, 7) = ?';
    params.push(month);
  }
  const projectId = opts && opts.projectId != null && opts.projectId !== '' ? Number(opts.projectId) : null;
  if (projectId != null) {
    if (!Number.isInteger(projectId) || projectId <= 0 || !hasW1Project) return map;
    extraSql += ' AND i.W1ProjectID = ?';
    params.push(projectId);
  }

  const rows = hdb.prepare(`
    SELECT m.W1AssetID AS asset_id,
           i.InvoiceID,
           i.GrandTotal,
           ${hasRecon ? "COALESCE(i.W1CostStatus, 'PENDING_REVIEW') AS W1CostStatus, i.W1CostBasisAmount," : "'PENDING_REVIEW' AS W1CostStatus, NULL AS W1CostBasisAmount,"}
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OurCostTotal
      FROM Invoices i
      JOIN Machines m ON m.MachineID = i.MachineID
     WHERE m.W1AssetID IS NOT NULL
       AND COALESCE(i.IsInternal, 0) = 1
       AND UPPER(i.Status) = 'FINALIZED'
       ${extraSql}
  `).all(...params);

  for (const r of rows) {
    const aid = Number(r.asset_id);
    if (!map.has(aid)) {
      map.set(aid, {
        count: 0,
        billed_total: 0,
        verified_count: 0,
        verified_total: 0,
        pending_count: 0,
        pending_total: 0,
        excluded_count: 0,
      });
    }
    const entry = map.get(aid);
    entry.count++;
    entry.billed_total = money.round2(entry.billed_total + Number(r.GrandTotal || 0));
    const st = r.W1CostStatus;
    if (st === 'INCLUDE_OUR_COST' || st === 'INCLUDE_BILLED') {
      const amt = r.W1CostBasisAmount != null
        ? Number(r.W1CostBasisAmount)
        : (st === 'INCLUDE_OUR_COST' ? (Number(r.OurCostTotal) > 0 ? Number(r.OurCostTotal) : Number(r.GrandTotal || 0)) : Number(r.GrandTotal || 0));
      entry.verified_count++;
      entry.verified_total = money.round2(entry.verified_total + amt);
    } else if (st === 'EXCLUDE_DUPLICATE' || st === 'SHOP_OVERHEAD') {
      entry.excluded_count++;
    } else {
      entry.pending_count++;
      entry.pending_total = money.round2(entry.pending_total + Number(r.GrandTotal || 0));
    }
  }
  return map;
}

/**
 * Resolve finalized internal Hydraulic invoices where MachineID is NULL
 * by matching BilledToName against WorkshopOne assets / aliases, creating or
 * reusing the linked Hydraulic Machine record. Non-destructive (only sets
 * MachineID when currently NULL; never mutates amounts or creates W1 assets).
 */
function backfillUnlinkedInternalInvoices({ dryRun = false, actor = 'system-auto' } = {}) {
  const hdb = hConn._db;
  if (!hdb || !hasCol(hdb, 'Machines', 'W1AssetID')) {
    return { skipped: true, reason: 'Migration 0019 not yet applied' };
  }
  const hasSuperseded = hasCol(hdb, 'Invoices', 'SupersededBy');
  const { byNorm, byAlias } = loadW1AssetIndex();

  const rows = hdb.prepare(`
    SELECT InvoiceID, InvoiceNo, BilledToName
      FROM Invoices
     WHERE COALESCE(IsInternal, 0) = 1
       AND UPPER(COALESCE(Status, '')) = 'FINALIZED'
       ${hasSuperseded ? 'AND SupersededBy IS NULL' : ''}
       AND MachineID IS NULL
       AND BilledToName IS NOT NULL
       AND TRIM(BilledToName) <> ''
  `).all();

  const stats = { scanned: rows.length, linked: 0, unmatched: 0, matchedInvoices: [], unmatchedNames: [] };
  const updInv = hdb.prepare('UPDATE Invoices SET MachineID = ? WHERE InvoiceID = ? AND MachineID IS NULL');

  for (const r of rows) {
    const raw = String(r.BilledToName || '').trim();
    if (!raw || /^internal\s*\/?\s*own\s*fleet$/i.test(raw) || SHOP_OVERHEAD_RE.test(raw)) {
      stats.unmatched++;
      stats.unmatchedNames.push(raw);
      continue;
    }
    const candidates = [raw, raw.replace(/^M-/i, ''), raw.split(/[\s(/]+/)[0]];
    let hit = null;
    for (const c of candidates) {
      const k = normCode(c);
      if (!k || k.length < 3) continue;
      hit = byNorm.get(k) || byAlias.get(k) || null;
      if (hit) break;
    }
    if (!hit) {
      stats.unmatched++;
      stats.unmatchedNames.push(raw);
      continue;
    }
    if (!dryRun) {
      const { machine } = ensureHydraulicMachineForAsset(hit.id, actor);
      if (machine && machine.MachineID) {
        updInv.run(machine.MachineID, r.InvoiceID);
      }
    }
    stats.linked++;
    stats.matchedInvoices.push({ invoiceId: r.InvoiceID, invoiceNo: r.InvoiceNo, billedTo: raw, assetId: hit.id, assetCode: hit.code });
  }
  return stats;
}

/**
 * Date-range, yearly, monthly, or lifetime internal Hydraulic Hose Shop cost
 * extractor for Cost Teardown & Final Reports.
 *
 * Returns integer-cent amounts for every finalized internal non-superseded invoice,
 * resolving W1AssetID via Machines.W1AssetID (with live BilledToName fallback when
 * MachineID is still NULL) and separating Shop Overhead / Unlinked bills so company
 * totals reconcile to the exact cent.
 *
 * basisMode:
 *   - 'effective'     (default): Verified basis when reviewed; fallback to our_cost or billed (per pendingBasis) when PENDING_REVIEW; 0 when EXCLUDE_DUPLICATE / SHOP_OVERHEAD.
 *   - 'verified_only' : Only INCLUDE_OUR_COST / INCLUDE_BILLED count in effective_cents.
 *   - 'billed'        : GrandTotal for all non-excluded vehicle bills.
 *   - 'our_cost'      : OurCostTotal (fallback GrandTotal) for all non-excluded vehicle bills.
 */
function getHydraulicCostsForRange({
  fromDate = null,
  toDate = null,
  year = null,
  month = null,
  assetId = null,
  projectId = null,
  basisMode = 'effective',
  pendingBasis = 'billed',
  includeItems = false,
} = {}) {
  const empty = {
    invoices: [],
    totals: {
      count: 0,
      linked_count: 0,
      unlinked_count: 0,
      overhead_count: 0,
      billed_cents: 0,
      our_cost_cents: 0,
      effective_cents: 0,
      verified_cents: 0,
      pending_cents: 0,
      excluded_cents: 0,
      overhead_cents: 0,
      unlinked_cents: 0,
      market_savings_cents: 0,
      verified_count: 0,
      pending_count: 0,
      excluded_count: 0,
    },
  };
  const hdb = hConn._db;
  if (!hdb) return empty;
  const hasInv = hdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'Invoices'").get();
  if (!hasInv) return empty;

  const hasLinks = hasCol(hdb, 'Machines', 'W1AssetID');
  const hasRecon = hasCol(hdb, 'Invoices', 'W1CostStatus');
  const hasSuperseded = hasCol(hdb, 'Invoices', 'SupersededBy');
  const hasWarranty = hasCol(hdb, 'Invoices', 'IsWarranty');
  const hasW1Job = hasCol(hdb, 'Invoices', 'W1JobCardID');
  const hasW1Project = hasCol(hdb, 'Invoices', 'W1ProjectID');

  const clauses = ["COALESCE(i.IsInternal, 0) = 1", "UPPER(COALESCE(i.Status, '')) = 'FINALIZED'"];
  const params = [];
  if (hasSuperseded) clauses.push('i.SupersededBy IS NULL');

  if (projectId != null && projectId !== '') {
    const pid = Number(projectId);
    if (!Number.isInteger(pid) || pid <= 0 || !hasW1Project) return empty;
    clauses.push('i.W1ProjectID = ?');
    params.push(pid);
  }

  if (month && /^\d{4}-\d{2}$/.test(String(month))) {
    clauses.push('substr(i.InvoiceDate, 1, 7) = ?');
    params.push(String(month));
  } else if (year && /^\d{4}$/.test(String(year))) {
    clauses.push('substr(i.InvoiceDate, 1, 4) = ?');
    params.push(String(year));
  }
  if (fromDate && /^\d{4}-\d{2}-\d{2}$/.test(String(fromDate))) {
    clauses.push('substr(i.InvoiceDate, 1, 10) >= ?');
    params.push(String(fromDate));
  }
  if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(String(toDate))) {
    clauses.push('substr(i.InvoiceDate, 1, 10) <= ?');
    params.push(String(toDate));
  }

  const rows = hdb.prepare(`
    SELECT i.InvoiceID, i.InvoiceNo,
           substr(i.InvoiceDate, 1, 10) AS InvoiceDate,
           substr(i.InvoiceDate, 1, 7) AS MonthKey,
           substr(i.InvoiceDate, 1, 4) AS YearKey,
           i.BilledToName, i.SubTotal, i.GrandTotal, i.Status,
           ${hasW1Job ? 'i.W1JobCardID,' : 'NULL AS W1JobCardID,'}
           ${hasW1Project ? 'i.W1ProjectID, i.W1ProjectSource,' : 'NULL AS W1ProjectID, NULL AS W1ProjectSource,'}
           ${hasWarranty ? 'COALESCE(i.IsWarranty, 0) AS IsWarranty,' : '0 AS IsWarranty,'}
           ${hasRecon ? "COALESCE(i.W1CostStatus, 'PENDING_REVIEW') AS W1CostStatus, i.W1CostBasisAmount, i.W1CostReviewedBy, i.W1CostReviewNote," : "'PENDING_REVIEW' AS W1CostStatus, NULL AS W1CostBasisAmount, NULL AS W1CostReviewedBy, NULL AS W1CostReviewNote,"}
           m.MachineID, m.Code AS MachineCode, m.Name AS MachineName,
           ${hasLinks ? 'm.W1AssetID, m.LinkStatus,' : 'NULL AS W1AssetID, NULL AS LinkStatus,'}
           COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0) AS OurCostTotal,
           COALESCE((SELECT SUM(COALESCE(ii.MarketBillRate, ii.Rate, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0) AS OutsideMarketTotal,
           (SELECT COUNT(*) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID) AS LineCount
      FROM Invoices i
      LEFT JOIN Machines m ON m.MachineID = i.MachineID
     WHERE ${clauses.join(' AND ')}
     ORDER BY i.InvoiceDate DESC, i.InvoiceID DESC
  `).all(...params);

  // Lazy-load W1 asset index only if any row is unlinked and needs live BilledToName fallback
  let w1Index = null;
  const resolveFallbackAssetId = (billedTo) => {
    const raw = String(billedTo || '').trim();
    if (!raw || /^internal\s*\/?\s*own\s*fleet$/i.test(raw) || SHOP_OVERHEAD_RE.test(raw)) return null;
    if (!w1Index) w1Index = loadW1AssetIndex();
    for (const c of [raw, raw.replace(/^M-/i, ''), raw.split(/[\s(/]+/)[0]]) {
      const k = normCode(c);
      if (!k || k.length < 3) continue;
      const hit = w1Index.byNorm.get(k) || w1Index.byAlias.get(k);
      if (hit) return hit.id;
    }
    return null;
  };

  const toCents = (n) => Math.round((Number(n) || 0) * 100);
  const targetAid = assetId != null ? Number(assetId) : null;

  let itemsByInvId = null;
  if (includeItems && rows.length) {
    itemsByInvId = new Map();
    const invIds = rows.map((r) => r.InvoiceID);
    const marks = invIds.map(() => '?').join(',');
    const itemRows = hdb.prepare(`
      SELECT InvoiceItemID, InvoiceID, ItemDescription, Unit, Length, Qty, Rate, Amount,
             UnitCostAtBilling, OurBillRate, MarketBillRate
        FROM InvoiceItems
       WHERE InvoiceID IN (${marks})
       ORDER BY InvoiceItemID ASC
    `).all(...invIds);
    for (const it of itemRows) {
      if (!itemsByInvId.has(it.InvoiceID)) itemsByInvId.set(it.InvoiceID, []);
      itemsByInvId.get(it.InvoiceID).push({
        id: it.InvoiceItemID,
        description: it.ItemDescription,
        unit: it.Unit,
        length: Number(it.Length || 0),
        qty: Number(it.Qty || 0),
        rate: money.round2(it.Rate || 0),
        amount: money.round2(it.Amount || 0),
        unit_cost: money.round2(it.UnitCostAtBilling || 0),
        our_cost: money.round2((Number(it.UnitCostAtBilling || 0)) * (Number(it.Qty || 0))),
      });
    }
  }

  const normalized = [];
  const totals = { ...empty.totals };

  for (const r of rows) {
    const isOverhead = r.LinkStatus === 'shop_overhead' || r.W1CostStatus === 'SHOP_OVERHEAD' || SHOP_OVERHEAD_RE.test(`${r.MachineName || ''} ${r.BilledToName || ''}`);
    const resolvedAssetId = r.W1AssetID != null
      ? Number(r.W1AssetID)
      : (isOverhead ? null : resolveFallbackAssetId(r.BilledToName));

    if (targetAid != null && resolvedAssetId !== targetAid) continue;

    const billedCents = toCents(r.GrandTotal);
    const ourCostRawCents = toCents(r.OurCostTotal);
    const ourCostCents = ourCostRawCents > 0 ? ourCostRawCents : billedCents;
    const outsideMarketCents = toCents(r.OutsideMarketTotal);
    const savingsCents = Math.max(0, outsideMarketCents - billedCents);

    const effectiveStatus = isOverhead && r.W1CostStatus === 'PENDING_REVIEW'
      ? 'SHOP_OVERHEAD'
      : (r.W1CostStatus || 'PENDING_REVIEW');

    let verifiedCents = 0;
    let pendingCents = 0;
    let excludedCents = 0;
    let effectiveCents = 0;

    if (effectiveStatus === 'INCLUDE_OUR_COST' || effectiveStatus === 'INCLUDE_BILLED') {
      const basisCents = r.W1CostBasisAmount != null
        ? toCents(r.W1CostBasisAmount)
        : (effectiveStatus === 'INCLUDE_OUR_COST' ? ourCostCents : billedCents);
      verifiedCents = basisCents;
      if (basisMode === 'billed') effectiveCents = billedCents;
      else if (basisMode === 'our_cost') effectiveCents = ourCostCents;
      else effectiveCents = basisCents;
      totals.verified_count++;
    } else if (effectiveStatus === 'EXCLUDE_DUPLICATE' || effectiveStatus === 'SHOP_OVERHEAD') {
      excludedCents = billedCents;
      effectiveCents = 0;
      if (effectiveStatus === 'SHOP_OVERHEAD') {
        totals.overhead_count++;
        totals.overhead_cents += billedCents;
      } else {
        totals.excluded_count++;
      }
    } else {
      const pendingFallbackCents = pendingBasis === 'our_cost' ? ourCostCents : billedCents;
      pendingCents = billedCents;
      if (basisMode === 'verified_only') effectiveCents = 0;
      else if (basisMode === 'our_cost') effectiveCents = ourCostCents;
      else if (basisMode === 'billed') effectiveCents = billedCents;
      else effectiveCents = resolvedAssetId != null ? pendingFallbackCents : 0;
      totals.pending_count++;
    }

    totals.count++;
    if (resolvedAssetId != null) {
      totals.linked_count++;
    } else if (!isOverhead) {
      totals.unlinked_count++;
      totals.unlinked_cents += billedCents;
    }
    totals.billed_cents += billedCents;
    totals.our_cost_cents += ourCostCents;
    totals.effective_cents += effectiveCents;
    totals.verified_cents += verifiedCents;
    totals.pending_cents += pendingCents;
    totals.excluded_cents += excludedCents;
    totals.market_savings_cents += savingsCents;

    const entry = {
      invoice_id: r.InvoiceID,
      invoice_no: r.InvoiceNo,
      invoice_date: r.InvoiceDate,
      month: r.MonthKey,
      year: Number(r.YearKey) || null,
      asset_id: resolvedAssetId,
      project_id: r.W1ProjectID != null ? Number(r.W1ProjectID) : null,
      project_id_source: r.W1ProjectSource || null,
      machine_id: r.MachineID || null,
      machine_code: r.MachineCode || null,
      machine_name: r.MachineName || r.BilledToName || null,
      billed_to: r.BilledToName || null,
      w1_job_card_id: r.W1JobCardID || null,
      cost_status: effectiveStatus,
      is_shop_overhead: isOverhead,
      is_warranty: Boolean(r.IsWarranty),
      line_count: Number(r.LineCount || 0),
      billed_cents: billedCents,
      our_cost_cents: ourCostCents,
      verified_cents: verifiedCents,
      pending_cents: pendingCents,
      excluded_cents: excludedCents,
      effective_cents: effectiveCents,
      market_savings_cents: savingsCents,
      review_note: r.W1CostReviewNote || null,
    };
    if (itemsByInvId) {
      entry.items = itemsByInvId.get(r.InvoiceID) || [];
    }
    normalized.push(entry);
  }

  return { invoices: normalized, totals };
}

/**
 * Finance Reconciliation Queue listing every finalized internal Hydraulic invoice
 * alongside its canonical WorkshopOne vehicle, linked Job Card, cost/market figures,
 * and same-month WorkshopOne overlap evidence.
 */
function getW1VehicleCostReconciliation({ month = null, status = null } = {}) {
  const hdb = hConn._db;
  const hasLinks = hasCol(hdb, 'Machines', 'W1AssetID');
  const hasRecon = hasCol(hdb, 'Invoices', 'W1CostStatus');
  if (!hasLinks) return { summary: { total: 0 }, items: [] };

  const { byId } = loadW1AssetIndex();
  const params = [];
  const clauses = ["COALESCE(i.IsInternal, 0) = 1", "UPPER(i.Status) = 'FINALIZED'"];
  if (month && /^\d{4}-\d{2}$/.test(month)) {
    clauses.push('substr(i.InvoiceDate, 1, 7) = ?');
    params.push(month);
  }

  const rows = hdb.prepare(`
    SELECT i.InvoiceID, i.InvoiceNo, substr(i.InvoiceDate, 1, 10) AS InvoiceDate,
           substr(i.InvoiceDate, 1, 7) AS MonthKey,
           i.BilledToName, i.GrandTotal, i.W1JobCardID,
           ${hasRecon ? "COALESCE(i.W1CostStatus, 'PENDING_REVIEW') AS W1CostStatus, i.W1CostBasisAmount, i.W1CostReviewedBy, i.W1CostReviewedAt, i.W1CostReviewNote," : "'PENDING_REVIEW' AS W1CostStatus, NULL AS W1CostBasisAmount, NULL AS W1CostReviewedBy, NULL AS W1CostReviewedAt, NULL AS W1CostReviewNote,"}
           m.MachineID, m.Code AS MachineCode, m.Name AS MachineName, m.W1AssetID, m.LinkStatus,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OurCostTotal,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.MarketBillRate, ii.Rate, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OutsideMarketTotal,
           (SELECT COUNT(*) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID) AS LineCount
      FROM Invoices i
      LEFT JOIN Machines m ON m.MachineID = i.MachineID
     WHERE ${clauses.join(' AND ')}
     ORDER BY i.InvoiceDate DESC, i.InvoiceID DESC
  `).all(...params);

  // Cache overlaps by assetId:monthKey so repeated invoices on same vehicle-month don't requery
  const overlapCache = new Map();
  const jobIds = [...new Set(rows.map((r) => r.W1JobCardID).filter(Boolean))];
  const jobMap = new Map();
  if (jobIds.length) {
    try {
      const marks = jobIds.map(() => '?').join(',');
      for (const jr of w1Db.all(`SELECT id, job_no, status, description FROM job_cards WHERE id IN (${marks})`, ...jobIds)) {
        jobMap.set(jr.id, jr);
      }
    } catch (_) {}
  }

  const allItems = rows.map((r) => {
    const asset = r.W1AssetID ? byId.get(r.W1AssetID) : null;
    const effectiveStatus = r.LinkStatus === 'shop_overhead' && r.W1CostStatus === 'PENDING_REVIEW'
      ? 'SHOP_OVERHEAD'
      : (r.W1CostStatus || 'PENDING_REVIEW');
    let overlaps = [];
    if (r.W1AssetID && r.MonthKey) {
      const key = `${r.W1AssetID}:${r.MonthKey}`;
      if (!overlapCache.has(key)) {
        overlapCache.set(key, findOverlapsForAssetMonths(r.W1AssetID, [r.MonthKey]));
      }
      overlaps = overlapCache.get(key);
    }
    const ourCostEffective = Number(r.OurCostTotal) > 0 ? Number(r.OurCostTotal) : Number(r.GrandTotal || 0);
    const jobInfo = r.W1JobCardID ? jobMap.get(r.W1JobCardID) : null;
    return {
      ...r,
      W1CostStatus: effectiveStatus,
      OurCostEffective: money.round2(ourCostEffective),
      MarketSavings: money.round2(Math.max(0, Number(r.OutsideMarketTotal || 0) - Number(r.GrandTotal || 0))),
      w1Asset: asset ? { id: asset.id, code: asset.code, registration: asset.registration, type: asset.type } : null,
      w1JobCard: jobInfo ? { id: jobInfo.id, job_no: jobInfo.job_no, status: jobInfo.status, description: jobInfo.description } : null,
      overlaps,
      hasOverlap: overlaps.length > 0,
    };
  });

  const summary = {
    total: allItems.length,
    pendingReview: 0,
    cleanPendingCount: 0,
    overlapPendingCount: 0,
    includedCount: 0,
    includedAmount: 0,
    excludedCount: 0,
    excludedAmount: 0,
    shopOverheadCount: 0,
    shopOverheadAmount: 0,
  };
  for (const it of allItems) {
    if (it.W1CostStatus === 'INCLUDE_OUR_COST' || it.W1CostStatus === 'INCLUDE_BILLED') {
      summary.includedCount++;
      const amt = it.W1CostBasisAmount != null
        ? Number(it.W1CostBasisAmount)
        : (it.W1CostStatus === 'INCLUDE_OUR_COST' ? it.OurCostEffective : Number(it.GrandTotal || 0));
      summary.includedAmount = money.round2(summary.includedAmount + amt);
    } else if (it.W1CostStatus === 'EXCLUDE_DUPLICATE') {
      summary.excludedCount++;
      summary.excludedAmount = money.round2(summary.excludedAmount + Number(it.GrandTotal || 0));
    } else if (it.W1CostStatus === 'SHOP_OVERHEAD') {
      summary.shopOverheadCount++;
      summary.shopOverheadAmount = money.round2(summary.shopOverheadAmount + Number(it.GrandTotal || 0));
    } else {
      summary.pendingReview++;
      if (it.w1Asset && !it.hasOverlap) summary.cleanPendingCount++;
      if (it.w1Asset && it.hasOverlap) summary.overlapPendingCount++;
    }
  }

  const filtered = status && status !== 'ALL'
    ? allItems.filter((it) => {
        if (status === 'INCLUDED') return it.W1CostStatus === 'INCLUDE_OUR_COST' || it.W1CostStatus === 'INCLUDE_BILLED';
        if (status === 'OVERLAPS') return it.W1CostStatus === 'PENDING_REVIEW' && it.hasOverlap;
        return it.W1CostStatus === status;
      })
    : allItems;

  return { summary, items: filtered };
}

function setInvoiceCostReconciliation(invoiceId, { status, note = '', actor = 'system', w1UserId = null } = {}) {
  const invId = Number(invoiceId);
  if (!Number.isFinite(invId) || invId <= 0) {
    const e = new Error('Valid invoiceId is required');
    e.httpStatus = 400;
    throw e;
  }
  const targetStatus = String(status || '').trim().toUpperCase();
  if (!VALID_COST_STATUSES.has(targetStatus)) {
    const e = new Error(`Invalid status "${status}". Expected one of: ${[...VALID_COST_STATUSES].join(', ')}`);
    e.httpStatus = 400;
    throw e;
  }
  const cleanNote = String(note || '').trim();
  if (targetStatus === 'EXCLUDE_DUPLICATE' && !cleanNote) {
    const e = new Error('A brief reason/reference is required when excluding a duplicate bill.');
    e.httpStatus = 400;
    throw e;
  }

  const hdb = hConn._db;
  if (!hasCol(hdb, 'Invoices', 'W1CostStatus')) {
    const e = new Error('Reconciliation migration 0020 is not yet applied');
    e.httpStatus = 500;
    throw e;
  }

  const inv = hdb.prepare(`
    SELECT i.InvoiceID, i.InvoiceNo, i.GrandTotal, i.IsInternal, i.Status, i.W1CostStatus,
           ROUND(COALESCE((SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0)) FROM InvoiceItems ii WHERE ii.InvoiceID = i.InvoiceID), 0), 2) AS OurCostTotal
      FROM Invoices i
     WHERE i.InvoiceID = ?
  `).get(invId);
  if (!inv) {
    const e = new Error('Hydraulic invoice not found');
    e.httpStatus = 404;
    throw e;
  }
  if (!inv.IsInternal || String(inv.Status || '').toUpperCase() !== 'FINALIZED') {
    const e = new Error('Only finalized internal fleet Hydraulic invoices can be reconciled into Vehicle P&L');
    e.httpStatus = 400;
    throw e;
  }

  let basisAmount = null;
  if (targetStatus === 'INCLUDE_OUR_COST') {
    basisAmount = money.round2(Number(inv.OurCostTotal) > 0 ? Number(inv.OurCostTotal) : Number(inv.GrandTotal || 0));
  } else if (targetStatus === 'INCLUDE_BILLED') {
    basisAmount = money.round2(Number(inv.GrandTotal || 0));
  } else if (targetStatus === 'EXCLUDE_DUPLICATE' || targetStatus === 'SHOP_OVERHEAD') {
    basisAmount = 0;
  }

  hdb.prepare(`
    UPDATE Invoices
       SET W1CostStatus = ?,
           W1CostBasisAmount = ?,
           W1CostReviewedBy = ?,
           W1CostReviewedAt = datetime('now','localtime'),
           W1CostReviewNote = ?
     WHERE InvoiceID = ?
  `).run(targetStatus, basisAmount, actor, cleanNote || null, invId);

  try {
    audit.log({
      user_id: w1UserId,
      username: actor,
      action: 'hydraulic.cost_reconcile',
      entity: 'hydraulic_invoice',
      entity_id: invId,
      details: { invoiceNo: inv.InvoiceNo, from: inv.W1CostStatus, to: targetStatus, basisAmount, note: cleanNote },
    });
  } catch (_) {}

  emitter.emit('hydraulic_updated', { type: 'cost_reconciled', invoiceId: invId, status: targetStatus });
  emitter.emit('dashboard_refresh', { source: 'hydraulic' });

  return {
    ok: true,
    invoiceId: invId,
    invoiceNo: inv.InvoiceNo,
    status: targetStatus,
    basisAmount,
    reviewedBy: actor,
    note: cleanNote,
  };
}

function bulkApproveCleanInvoices({ basis = 'INCLUDE_OUR_COST', month = null, actor = 'system', w1UserId = null } = {}) {
  const targetStatus = basis === 'INCLUDE_BILLED' ? 'INCLUDE_BILLED' : 'INCLUDE_OUR_COST';
  const recon = getW1VehicleCostReconciliation({ month, status: 'PENDING_REVIEW' });
  const cleanOnes = recon.items.filter((it) => it.w1Asset && !it.hasOverlap);
  const approved = [];
  for (const it of cleanOnes) {
    approved.push(
      setInvoiceCostReconciliation(it.InvoiceID, {
        status: targetStatus,
        note: 'Bulk-approved clean (zero WorkshopOne overlap)',
        actor,
        w1UserId,
      })
    );
  }
  return {
    ok: true,
    basis: targetStatus,
    approvedCount: approved.length,
    approvedTotal: money.round2(approved.reduce((s, a) => s + Number(a.basisAmount || 0), 0)),
    skippedOverlaps: recon.summary.overlapPendingCount,
  };
}

/**
 * Global search across Hydraulic Invoices, Customers, Machines, and Stock SKUs
 * for WorkshopOne's Ctrl+K Command Palette.
 */
function searchHydraulicGlobal(query, limit = 8) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const lim = Math.max(1, Math.min(20, Number(limit) || 8));
  const like = `%${q}%`;
  const hdb = hConn._db;
  const results = [];

  try {
    const invs = hdb.prepare(`
      SELECT InvoiceID, InvoiceNo, BilledToName, GrandTotal, Status, IsInternal, substr(InvoiceDate,1,10) AS InvoiceDate
        FROM Invoices
       WHERE InvoiceNo LIKE ? OR BilledToName LIKE ?
       ORDER BY InvoiceID DESC
       LIMIT ?
    `).all(like, like, lim);
    for (const i of invs) {
      results.push({
        kind: 'hydraulic_invoice',
        title: `${i.InvoiceNo} — ${i.BilledToName || 'Customer'}`,
        subtitle: `${i.IsInternal ? 'Internal Fleet' : 'External'} · ${i.Status} · Rs. ${Number(i.GrandTotal || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} (${i.InvoiceDate || ''})`,
        hash: '#/hydraulic-invoices',
        badge: 'Hydraulic Bill',
      });
    }
  } catch (_) {}

  try {
    const items = hdb.prepare(`
      SELECT InventoryID, UniqueID, ProductName, SpecificationCode, Qty, Unit
        FROM Inventory
       WHERE UniqueID LIKE ? OR ProductName LIKE ? OR SpecificationCode LIKE ?
       ORDER BY ProductName ASC
       LIMIT ?
    `).all(like, like, like, Math.min(5, lim));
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
    const custs = hdb.prepare(`
      SELECT CustomerID, Name, Kind
        FROM Customers
       WHERE Name LIKE ?
       ORDER BY Name ASC
       LIMIT ?
    `).all(like, Math.min(4, lim));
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

/**
 * Executive KPI summary for WorkshopOne's Consolidated Master Cockpit.
 */
function getExecutiveSummary({ month = null } = {}) {
  const hdb = hConn._db;
  const ym = month || new Date().toISOString().slice(0, 7);

  const invMonth = hdb.prepare(`
    SELECT COALESCE(IsInternal, 0) AS is_internal,
           COUNT(*) AS cnt,
           ROUND(COALESCE(SUM(GrandTotal), 0), 2) AS total
      FROM Invoices
     WHERE UPPER(Status) = 'FINALIZED' AND substr(InvoiceDate, 1, 7) = ?
     GROUP BY COALESCE(IsInternal, 0)
  `).all(ym);

  const invAll = hdb.prepare(`
    SELECT COALESCE(IsInternal, 0) AS is_internal,
           COUNT(*) AS cnt,
           ROUND(COALESCE(SUM(GrandTotal), 0), 2) AS total
      FROM Invoices
     WHERE UPPER(Status) = 'FINALIZED'
     GROUP BY COALESCE(IsInternal, 0)
  `).all();

  const pick = (arr, internal) => arr.find((r) => Number(r.is_internal) === internal) || { cnt: 0, total: 0 };

  const lowStock = hdb.prepare(`
    SELECT COUNT(*) AS cnt,
           ROUND(COALESCE(SUM(COALESCE(Qty, 0) * COALESCE(Cost, 0)), 0), 2) AS total_value
      FROM Inventory
     WHERE COALESCE(Qty, 0) <= COALESCE(ReorderLevel, 5)
  `).get() || { cnt: 0 };

  const invTotal = hdb.prepare(`
    SELECT COUNT(*) AS sku_count,
           ROUND(COALESCE(SUM(COALESCE(Qty, 0) * COALESCE(Cost, 0)), 0), 2) AS stock_value
      FROM Inventory
  `).get() || { sku_count: 0, stock_value: 0 };

  const glBal = (code) => {
    const row = hdb.prepare(`
      SELECT ROUND(COALESCE(SUM(jl.Debit - jl.Credit), 0), 2) AS net
        FROM JournalLines jl
        JOIN Accounts a ON a.AccountID = jl.AccountID
       WHERE a.Code = ?
    `).get(code);
    return row ? Number(row.net || 0) : 0;
  };

  let pendingLabourBills = { cnt: 0, total: 0 };
  try {
    pendingLabourBills = hdb.prepare(`
      SELECT COUNT(*) AS cnt, ROUND(COALESCE(SUM(TotalAmount), 0), 2) AS total
        FROM LabourBills
       WHERE Status != 'CLOSED'
    `).get() || { cnt: 0, total: 0 };
  } catch (_) {}

  let machineLinkCounts = { linked: 0, shop_overhead: 0, unmatched: 0 };
  if (hasCol(hdb, 'Machines', 'W1AssetID')) {
    const ml = hdb.prepare(`
      SELECT SUM(CASE WHEN W1AssetID IS NOT NULL THEN 1 ELSE 0 END) AS linked,
             SUM(CASE WHEN LinkStatus = 'shop_overhead' THEN 1 ELSE 0 END) AS shop_overhead,
             SUM(CASE WHEN W1AssetID IS NULL AND COALESCE(LinkStatus, 'unmatched') NOT IN ('shop_overhead','external') THEN 1 ELSE 0 END) AS unmatched
        FROM Machines
    `).get();
    if (ml) {
      machineLinkCounts = {
        linked: Number(ml.linked || 0),
        shop_overhead: Number(ml.shop_overhead || 0),
        unmatched: Number(ml.unmatched || 0),
      };
    }
  }

  let reconciliationCounts = { pending: 0, included: 0, includedAmount: 0, excluded: 0 };
  if (hasCol(hdb, 'Invoices', 'W1CostStatus')) {
    const rc = hdb.prepare(`
      SELECT SUM(CASE WHEN COALESCE(W1CostStatus,'PENDING_REVIEW') = 'PENDING_REVIEW' THEN 1 ELSE 0 END) AS pending,
             SUM(CASE WHEN W1CostStatus IN ('INCLUDE_OUR_COST','INCLUDE_BILLED') THEN 1 ELSE 0 END) AS included,
             ROUND(COALESCE(SUM(CASE WHEN W1CostStatus IN ('INCLUDE_OUR_COST','INCLUDE_BILLED') THEN COALESCE(W1CostBasisAmount, GrandTotal, 0) ELSE 0 END), 0), 2) AS included_amt,
             SUM(CASE WHEN W1CostStatus = 'EXCLUDE_DUPLICATE' THEN 1 ELSE 0 END) AS excluded
        FROM Invoices
       WHERE COALESCE(IsInternal, 0) = 1 AND UPPER(Status) = 'FINALIZED'
    `).get();
    if (rc) {
      reconciliationCounts = {
        pending: Number(rc.pending || 0),
        included: Number(rc.included || 0),
        includedAmount: Number(rc.included_amt || 0),
        excluded: Number(rc.excluded || 0),
      };
    }
  }

  return {
    monthKey: ym,
    monthExternalInvoices: pick(invMonth, 0).cnt,
    monthExternalRevenue: pick(invMonth, 0).total,
    monthInternalInvoices: pick(invMonth, 1).cnt,
    monthInternalWorkValue: pick(invMonth, 1).total,
    allTimeExternalRevenue: pick(invAll, 0).total,
    allTimeInternalWorkValue: pick(invAll, 1).total,
    cashOnHand: glBal('1110'),
    receivables: glBal('1200'),
    inventoryGlBalance: glBal('1300'),
    inventorySkuCount: invTotal.sku_count,
    inventoryShelfValue: invTotal.stock_value,
    lowStockCount: lowStock.cnt,
    pendingLabourBillsCount: pendingLabourBills.cnt,
    pendingLabourBillsAmount: pendingLabourBills.total,
    machineLinks: machineLinkCounts,
    reconciliation: reconciliationCounts,
  };
}

/**
 * RBAC-scoped badge counts for WorkshopOne sidebar navigation.
 */
function getNavBadgeCounts(w1User) {
  if (!w1User) return {};
  const hdb = hConn._db;
  const out = {};

  try {
    const isAdmin = Array.isArray(w1User.roles) && w1User.roles.includes('admin');
    const statuses = [];
    if (isAdmin) {
      statuses.push('GENERATED', 'RETURNED', 'CERTIFIED', 'OM_APPROVED', 'HO_APPROVED');
    } else {
      if (hasCap(w1User, 'hydraulic.labourbill.certify')) statuses.push('GENERATED', 'RETURNED');
      if (hasCap(w1User, 'hydraulic.labourbill.approve_om')) statuses.push('CERTIFIED');
      if (hasCap(w1User, 'hydraulic.labourbill.approve_ho')) statuses.push('OM_APPROVED');
      if (hasCap(w1User, 'hydraulic.labourbill.pay')) statuses.push('HO_APPROVED');
    }
    if (statuses.length) {
      const marks = statuses.map(() => '?').join(',');
      const row = hdb.prepare(`SELECT COUNT(*) AS c FROM LabourBills WHERE Status IN (${marks})`).get(...statuses);
      if (row && row.c > 0) {
        out['hydraulic-labour-bills'] = { count: row.c, tone: 'red' };
      }
    }
  } catch (_) {}

  try {
    if ((Array.isArray(w1User.roles) && w1User.roles.includes('admin')) || hasCap(w1User, 'hydraulic.inventory.read')) {
      const row = hdb.prepare('SELECT COUNT(*) AS c FROM Inventory WHERE COALESCE(Qty, 0) <= COALESCE(ReorderLevel, 5)').get();
      if (row && row.c > 0) {
        out['hydraulic-inventory'] = { count: row.c, tone: 'amber' };
      }
    }
  } catch (_) {}

  return out;
}

// ---- Express Router mounted inside /api/hydraulic ---------------------------
const router = express.Router();

router.get('/api/w1-assets/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 40));
    if (hConn.client === 'postgres') {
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
    }
    if (!q) {
      const rows = w1Db.all(
        `SELECT id, code, registration, ec_code, brand, type, status, NULL AS matched_alias
           FROM assets
          ORDER BY in_register DESC, code ASC
          LIMIT ?`,
        limit
      );
      return res.json(rows);
    }

    const like = `%${q}%`;
    const qNorm = normCode(q);
    const normLike = qNorm ? `%${qNorm}%` : null;
    const aliasClause = normLike
      ? '(al.raw_text LIKE ? OR al.raw_norm LIKE ?)'
      : 'al.raw_text LIKE ?';
    const aliasParams = normLike ? [like, normLike] : [like];

    const whereParts = [
      'a.code LIKE ?',
      'a.registration LIKE ?',
      'a.ec_code LIKE ?',
      'a.brand LIKE ?',
      'a.type LIKE ?',
    ];
    const whereParams = [like, like, like, like, like];
    if (normLike) {
      whereParts.push(
        'a.code_norm LIKE ?',
        "UPPER(REPLACE(REPLACE(COALESCE(a.registration, ''), '-', ''), ' ', '')) LIKE ?",
        "UPPER(REPLACE(REPLACE(COALESCE(a.ec_code, ''), '-', ''), ' ', '')) LIKE ?"
      );
      whereParams.push(normLike, normLike, normLike);
    }
    whereParts.push(`EXISTS (SELECT 1 FROM asset_aliases al WHERE al.asset_id = a.id AND ${aliasClause})`);
    whereParams.push(...aliasParams);

    const rows = w1Db.all(
      `SELECT a.id, a.code, a.registration, a.ec_code, a.brand, a.type, a.status,
              (SELECT al.raw_text
                 FROM asset_aliases al
                WHERE al.asset_id = a.id AND ${aliasClause}
                ORDER BY al.resolved DESC, al.hit_count DESC, al.id ASC
                LIMIT 1) AS matched_alias
         FROM assets a
        WHERE ${whereParts.join(' OR ')}
        ORDER BY a.in_register DESC, a.code ASC
        LIMIT ?`,
      ...aliasParams,
      ...whereParams,
      limit
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/w1-jobcards/search', async (req, res) => {
  try {
    if (hConn.client === 'postgres') {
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
    }
    const hdb = hConn._db;
    let assetId = parseInt(req.query.assetId, 10) || null;
    if (!assetId && req.query.machineId && hasCol(hdb, 'Machines', 'W1AssetID')) {
      const m = hdb.prepare('SELECT W1AssetID FROM Machines WHERE MachineID = ?').get(Number(req.query.machineId));
      if (m && m.W1AssetID) assetId = m.W1AssetID;
    }
    if (!assetId && req.query.machineName && hasCol(hdb, 'Machines', 'W1AssetID')) {
      const nm = String(req.query.machineName).trim();
      const m = hdb.prepare('SELECT W1AssetID FROM Machines WHERE UPPER(Name) = UPPER(?) OR UPPER(Code) = UPPER(?) LIMIT 1').get(nm, nm);
      if (m && m.W1AssetID) assetId = m.W1AssetID;
    }

    const q = String(req.query.q || '').trim();
    const openOnly = req.query.openOnly === '1' || req.query.openOnly === 'true';
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 30));

    const clauses = [];
    const params = [];
    if (assetId) {
      clauses.push('j.asset_id = ?');
      params.push(assetId);
    }
    if (openOnly) {
      clauses.push(jobstate.openSql('j'));
    }
    if (q) {
      clauses.push('(j.job_no LIKE ? OR j.description LIKE ? OR a.code LIKE ? OR a.registration LIKE ?)');
      params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }

    const rows = w1Db.all(`
      SELECT j.id, j.job_no, j.type, j.status, j.description, j.asset_id,
             a.code AS asset_code, a.registration AS asset_reg, a.type AS asset_type,
             substr(COALESCE(j.started_at, j.created_at), 1, 10) AS started_date,
             COALESCE(j.total_cost, 0) AS total_cost
        FROM job_cards j
        LEFT JOIN assets a ON a.id = j.asset_id
       ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
       ORDER BY CASE WHEN ${jobstate.openSql('j')} THEN 0 ELSE 1 END ASC, j.id DESC
       LIMIT ?
    `, ...params, limit);

    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/machines/ensure-for-w1-asset', async (req, res) => {
  try {
    const w1AssetId = req.body && req.body.w1AssetId;
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    const out = hConn.client === 'postgres'
      ? await ensureHydraulicMachineForAssetPg(w1AssetId, actor)
      : ensureHydraulicMachineForAsset(w1AssetId, actor);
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

    if (hConn.client === 'postgres') {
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
    }

    const hdb = hConn._db;
    const inv = hdb.prepare('SELECT InvoiceID, InvoiceNo, MachineID FROM Invoices WHERE InvoiceID = ?').get(invId);
    if (!inv) return res.status(404).json({ error: 'Hydraulic invoice not found' });

    if (rawJobId === null || rawJobId === '' || rawJobId === undefined) {
      hdb.prepare('UPDATE Invoices SET W1JobCardID = NULL WHERE InvoiceID = ?').run(invId);
      emitter.emit('job_updated', { source: 'hydraulic', invoiceId: invId });
      return res.json({ ok: true, invoiceId: invId, w1JobCardId: null });
    }

    const jobId = Number(rawJobId);
    const w1Job = w1Db.get('SELECT id, job_no, asset_id, status FROM job_cards WHERE id = ?', jobId);
    if (!w1Job) return res.status(404).json({ error: 'WorkshopOne job card not found' });

    hdb.prepare('UPDATE Invoices SET W1JobCardID = ? WHERE InvoiceID = ?').run(w1Job.id, invId);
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
    res.json({ ok: true, invoiceId: invId, w1JobCardId: w1Job.id, w1JobNo: w1Job.job_no });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/jobs/:id/link-w1-job', async (req, res) => {
  try {
    const hydJobId = Number(req.params.id);
    if (!Number.isFinite(hydJobId) || hydJobId <= 0) return res.status(400).json({ error: 'Valid hydraulic job ID required' });
    const rawJobId = req.body ? req.body.w1JobCardId : null;

    if (hConn.client === 'postgres') {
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
    }

    const hdb = hConn._db;
    const hJob = hdb.prepare('SELECT JobID, JobNo, InvoiceID FROM JobCards WHERE JobID = ?').get(hydJobId);
    if (!hJob) return res.status(404).json({ error: 'Hydraulic job card not found' });

    if (rawJobId === null || rawJobId === '' || rawJobId === undefined) {
      hdb.prepare('UPDATE JobCards SET W1JobCardID = NULL WHERE JobID = ?').run(hydJobId);
      return res.json({ ok: true, jobId: hydJobId, w1JobCardId: null });
    }

    const jobId = Number(rawJobId);
    const w1Job = w1Db.get('SELECT id, job_no FROM job_cards WHERE id = ?', jobId);
    if (!w1Job) return res.status(404).json({ error: 'WorkshopOne job card not found' });

    hdb.prepare('UPDATE JobCards SET W1JobCardID = ? WHERE JobID = ?').run(w1Job.id, hydJobId);
    if (hJob.InvoiceID) {
      hdb.prepare('UPDATE Invoices SET W1JobCardID = ? WHERE InvoiceID = ?').run(w1Job.id, hJob.InvoiceID);
    }
    emitter.emit('job_updated', { id: w1Job.id, source: 'hydraulic', hydJobId });
    res.json({ ok: true, jobId: hydJobId, w1JobCardId: w1Job.id, w1JobNo: w1Job.job_no });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/w1-vehicle-costs', async (req, res) => {
  try {
    const month = req.query.month ? String(req.query.month).trim() : null;
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
    if (isPg()) {
      const hydConn = require('./db');
      const { coreDb } = require('../db/runtime');
      const [invRows, assets] = await Promise.all([
        hydConn.query(`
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
    }
    res.json(getW1VehicleCostReconciliation({ month, status }));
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
    const w1UserId = (req.w1User && req.w1User.id) || null;
    if (isPg()) {
      const hydConn = require('./db');
      const basis = body.basis === 'INCLUDE_BILLED' ? 'INCLUDE_BILLED' : 'INCLUDE_OUR_COST';
      const nowIso = new Date().toISOString();
      const rows = await hydConn.query(`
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
        await hydConn.execute(
          'UPDATE Invoices SET W1CostStatus = ?, W1CostBasisAmount = ?, W1CostReviewedBy = ?, W1CostReviewedAt = ? WHERE InvoiceID = ?',
          [basis, Math.round(amt * 100) / 100, actor, nowIso, r.InvoiceID]
        );
        approved++;
      }
      return res.json({ ok: true, approved, basis });
    }
    const out = bulkApproveCleanInvoices({
      basis: body.basis || 'INCLUDE_OUR_COST',
      month: body.month || null,
      actor,
      w1UserId,
    });
    res.json(out);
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
    const w1UserId = (req.w1User && req.w1User.id) || null;
    if (isPg()) {
      const hydConn = require('./db');
      const invId = Number(req.params.invoiceId);
      const st = String(body.status || 'PENDING_REVIEW').toUpperCase();
      const inv = (await hydConn.query(`
        SELECT i.InvoiceID, i.GrandTotal,
               COALESCE((SELECT SUM(COALESCE(it.UnitCostAtBilling, 0) * COALESCE(it.Qty, 1)) FROM InvoiceItems it WHERE it.InvoiceID = i.InvoiceID), 0) AS OurCost
          FROM Invoices i WHERE i.InvoiceID = ?
      `, [invId]))[0];
      if (!inv) return res.status(404).json({ error: 'Invoice not found' });
      const basisAmt = st === 'INCLUDE_OUR_COST' ? Number(inv.OurCost || inv.GrandTotal || 0) : (st === 'INCLUDE_BILLED' ? Number(inv.GrandTotal || 0) : 0);
      await hydConn.execute(
        'UPDATE Invoices SET W1CostStatus = ?, W1CostBasisAmount = ?, W1CostReviewNote = ?, W1CostReviewedBy = ?, W1CostReviewedAt = ? WHERE InvoiceID = ?',
        [st, Math.round(basisAmt * 100) / 100, body.note || '', actor, new Date().toISOString(), invId]
      );
      return res.json({ ok: true, invoice_id: invId, w1_cost_status: st, cost_basis: Math.round(basisAmt * 100) / 100 });
    }
    const out = setInvoiceCostReconciliation(req.params.invoiceId, {
      status: body.status,
      note: body.note || '',
      actor,
      w1UserId,
    });
    res.json(out);
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message });
  }
});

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

router.get('/api/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = parseInt(req.query.limit, 10) || 8;
    if (hConn.client === 'postgres') {
      return res.json({ results: await searchHydraulicGlobalPg(q, limit) });
    }
    res.json({ results: searchHydraulicGlobal(q, limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/machines/w1-links', async (_req, res) => {
  try {
    if (hConn.client === 'postgres') {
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
    }
    res.json(getMachineLinksReport());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/machines/sync-w1-links', async (req, res) => {
  try {
    const actor = (req.user && (req.user.username || req.user.sub)) || 'admin';
    if (hConn.client === 'postgres') {
      const stats = await autoSyncMachineLinksPg({ actor });
      const report = await getMachineLinksReportPg();
      return res.json({ ok: true, stats, report });
    }
    const stats = autoSyncMachineLinks({ actor });
    res.json({ ok: true, stats, report: getMachineLinksReport() });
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

    if (hConn.client === 'postgres') {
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
    }

    const hdb = hConn._db;
    const machine = hdb.prepare('SELECT MachineID, Code, Name FROM Machines WHERE MachineID = ?').get(machineId);
    if (!machine) return res.status(404).json({ error: 'Machine not found' });

    if (linkStatus === 'shop_overhead' || linkStatus === 'unmatched' || linkStatus === 'external') {
      hdb.prepare(`
        UPDATE Machines
           SET W1AssetID = NULL, LinkStatus = ?, LinkedAt = datetime('now','localtime'), LinkedBy = ?
         WHERE MachineID = ?
      `).run(linkStatus, actor, machineId);
      if (linkStatus === 'shop_overhead' && hasCol(hdb, 'Invoices', 'W1CostStatus')) {
        hdb.prepare(`
          UPDATE Invoices SET W1CostStatus = 'SHOP_OVERHEAD'
           WHERE MachineID = ? AND COALESCE(W1CostStatus, 'PENDING_REVIEW') = 'PENDING_REVIEW'
        `).run(machineId);
      }
      return res.json({ ok: true, machineId, w1AssetId: null, linkStatus });
    }

    const targetId = Number(w1AssetId);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Provide a valid w1AssetId or linkStatus (shop_overhead/unmatched)' });
    }
    const asset = w1Db.get('SELECT id, code, registration FROM assets WHERE id = ?', targetId);
    if (!asset) return res.status(404).json({ error: 'WorkshopOne asset not found' });

    hdb.prepare(`
      UPDATE Machines
         SET W1AssetID = ?, LinkStatus = 'manual', LinkedAt = datetime('now','localtime'), LinkedBy = ?
       WHERE MachineID = ?
    `).run(asset.id, actor, machineId);

    // If invoices on this machine were previously tagged SHOP_OVERHEAD, reset to PENDING_REVIEW
    if (hasCol(hdb, 'Invoices', 'W1CostStatus')) {
      hdb.prepare(`
        UPDATE Invoices SET W1CostStatus = 'PENDING_REVIEW'
         WHERE MachineID = ? AND W1CostStatus = 'SHOP_OVERHEAD'
      `).run(machineId);
    }

    res.json({ ok: true, machineId, w1AssetId: asset.id, linkStatus: 'manual', asset });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Idempotently sync active WorkshopOne mechanics into Hydraulic's `Workers` table
 * without creating duplicates (matches case-insensitively on trimmed name).
 */
function syncWorkersFromW1Mechanics({ actor = 'system' } = {}) {
  const hdb = hConn._db;
  const w1Mechanics = w1Db.all(`
    SELECT id, name, name_norm, status
      FROM mechanics
     WHERE COALESCE(active, 1) = 1
       AND TRIM(COALESCE(name, '')) != ''
     ORDER BY name ASC
  `);
  const existing = hdb.prepare('SELECT WorkerID, Name FROM Workers').all();
  const seen = new Set(existing.map((w) => String(w.Name || '').trim().toLowerCase()));
  const ins = hdb.prepare(`
    INSERT INTO Workers (Name, Role, Active, CreatedAt)
    VALUES (?, 'Workshop Mechanic', 1, datetime('now','localtime'))
  `);

  let addedCount = 0;
  const addedNames = [];
  const runTx = hdb.transaction(() => {
    for (const m of w1Mechanics) {
      const cleanName = String(m.name || '').trim();
      const key = cleanName.toLowerCase();
      if (!cleanName || seen.has(key)) continue;
      ins.run(cleanName);
      seen.add(key);
      addedCount++;
      addedNames.push(cleanName);
    }
  });
  runTx();

  const workers = hdb.prepare('SELECT * FROM Workers WHERE COALESCE(Active, 1) = 1 ORDER BY Name ASC').all();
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

router.get('/api/w1-mechanics', async (req, res) => {
  try {
    if (hConn.client === 'postgres') {
      const { workshopDb } = require('../db/runtime');
      const db = await workshopDb(req.user);
      const rows = await db.all(`
        SELECT id, name, status, active
          FROM ${db.schema}.mechanics
         WHERE COALESCE(active, TRUE) = TRUE
         ORDER BY name ASC
      `);
      return res.json(rows);
    }
    const rows = w1Db.all(`
      SELECT id, name, status, active
        FROM mechanics
       WHERE COALESCE(active, 1) = 1
       ORDER BY name ASC
    `);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/workers/sync-from-w1', async (req, res) => {
  try {
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    if (hConn.client === 'postgres') {
      return res.json(await syncWorkersFromW1MechanicsPg({ actor, user: req.user }));
    }
    res.json(syncWorkersFromW1Mechanics({ actor }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = {
  router,
  autoSyncMachineLinks,
  autoSyncMachineLinksPg,
  backfillUnlinkedInternalInvoices,
  ensureHydraulicMachineForAsset,
  ensureHydraulicMachineForAssetPg,
  syncWorkersFromW1Mechanics,
  syncWorkersFromW1MechanicsPg,
  getMachineLinksReport,
  getMachineLinksReportPg,
  getHydraulicWorkForJobCard,
  getInternalCostsForAsset,
  getFleetHydraulicCostMap,
  getHydraulicCostsForRange,
  getW1VehicleCostReconciliation,
  setInvoiceCostReconciliation,
  bulkApproveCleanInvoices,
  searchHydraulicGlobal,
  searchHydraulicGlobalPg,
  getExecutiveSummary,
  getNavBadgeCounts,
};
