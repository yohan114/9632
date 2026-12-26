'use strict';

/**
 * System-Admin-only job card reassignment and two-way interchange engine (PostgreSQL 16+).
 *
 * Allows a System Admin (`isAdmin(user)`) to move or swap daily work done and
 * materials (parts, MRNs/MRN lines, store issues, oil issues, general item issues)
 * between job cards — including CLOSED and PARTIALLY_CLOSED cards — while keeping
 * job totals, closed snapshots, vehicle monthly rollups, mechanic labour, and the
 * audit trail completely consistent.
 */

const { isAdmin } = require('./access_async');
const { toInt } = require('./http');
const costing = require('./costing');
const mechanics = require('./mechanics');
const emitter = require('./emitter');

const ITEM_KEYS = ['daily_work', 'parts', 'mrns', 'mrn_lines', 'issues', 'oil_issues', 'general_issues'];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function assertAdmin(user) {
  if (!isAdmin(user)) {
    throw httpError(403, 'Only System Admin can reassign or interchange job card items.');
  }
}

function isGeneralCard(job) {
  return Boolean(job && /^general-workshop(:|$)/.test(job.legacy_ref || ''));
}

function parseIds(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const n = toInt(raw);
    if (n && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function normalizeItems(raw = {}) {
  const out = {};
  let total = 0;
  for (const k of ITEM_KEYS) {
    out[k] = parseIds(raw && raw[k]);
    total += out[k].length;
  }
  return { items: out, total };
}

function addBucket(map, assetId, dateStr) {
  if (!assetId || !dateStr) return;
  const ym = String(dateStr).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return;
  const [year, month] = ym.split('-').map(Number);
  if (!year || !month) return;
  map.set(`${assetId}:${ym}`, { assetId, year, month });
}

function addWorkMonth(set, dateStr) {
  if (!dateStr) return;
  const ym = String(dateStr).slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(ym)) set.add(ym);
}

async function captureJobContext(repo, jobId, ctx) {
  if (!jobId) return;
  ctx.affectedJobs.add(jobId);
  if (ctx.capturedJobs.has(jobId)) return;
  ctx.capturedJobs.add(jobId);
  const job = await repo.get('SELECT id, asset_id FROM job_cards WHERE id = ?', jobId);
  if (!job || !job.asset_id) return;
  for (const b of await costing.vehicleMonthsForJobAsync(repo, job.id, job.asset_id)) {
    ctx.buckets.set(`${b.assetId}:${b.year}-${String(b.month).padStart(2, '0')}`, b);
  }
}

async function maybeReassignMin(repo, minId, targetJob) {
  if (!minId) return;
  const remaining = await repo.get(
    'SELECT COUNT(*) AS c FROM issues WHERE min_id = ? AND COALESCE(job_id, 0) <> ?',
    minId, targetJob.id
  );
  if (remaining && Number(remaining.c) === 0) {
    await repo.run(
      'UPDATE min_notes SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
      targetJob.id, targetJob.asset_id || null, minId
    );
  }
}

async function syncIssueRecord(repo, issueRow, targetJob, ctx) {
  if (!issueRow) return;
  if (issueRow.job_id) await captureJobContext(repo, issueRow.job_id, ctx);
  addBucket(ctx.buckets, issueRow.asset_id, issueRow.issue_date);
  addBucket(ctx.buckets, targetJob.asset_id, issueRow.issue_date);

  await repo.run(
    'UPDATE issues SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
    targetJob.id, targetJob.asset_id || null, issueRow.id
  );
  await repo.run(
    "UPDATE stock_moves SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE source_table = 'issues' AND source_id = ?",
    targetJob.id, targetJob.asset_id || null, issueRow.id
  );
  await repo.run(
    'UPDATE general_item_txns SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE source_issue_id = ?',
    targetJob.id, targetJob.asset_id || null, issueRow.id
  );
  await repo.run(
    'UPDATE stock_ledger SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE source_issue_id = ?',
    targetJob.id, targetJob.asset_id || null, issueRow.id
  );
  await maybeReassignMin(repo, issueRow.min_id, targetJob);
}

async function maybeReassignMrn(repo, mrnId, oldJobId, targetJob, ctx) {
  if (!mrnId) return;
  const m = await repo.get('SELECT * FROM mrn WHERE id = ?', mrnId);
  if (!m) return;
  if (m.job_id) await captureJobContext(repo, m.job_id, ctx);
  if (m.job_id !== oldJobId && m.job_id != null) return;
  const stillOnOld = await repo.get(
    `SELECT COUNT(*) AS c
       FROM mrn_lines ml
       JOIN job_parts jp ON jp.mrn_line_id = ml.id
      WHERE ml.mrn_id = ? AND jp.job_id = ?`,
    mrnId, oldJobId
  );
  if (stillOnOld && Number(stillOnOld.c) > 0) return;
  await repo.run(
    'UPDATE mrn SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
    targetJob.id, targetJob.asset_id || null, mrnId
  );
}

async function moveGrnLinks(repo, grnIds, oldJobId, targetJob, ctx) {
  if (!grnIds.length || !oldJobId) return;
  const ph = grnIds.map(() => '?').join(',');
  const linkedParts = await repo.all(
    `SELECT * FROM job_parts WHERE source_type = 'grn' AND source_id IN (${ph}) AND job_id = ?`,
    ...grnIds, oldJobId
  );
  for (const jp of linkedParts) {
    await captureJobContext(repo, jp.job_id, ctx);
    await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, jp.id);
  }
  const grnIssues = await repo.all(
    `SELECT * FROM issues WHERE grn_id IN (${ph}) AND job_id = ?`,
    ...grnIds, oldJobId
  );
  for (const iss of grnIssues) {
    await syncIssueRecord(repo, iss, targetJob, ctx);
    const issParts = await repo.all("SELECT * FROM job_parts WHERE source_type = 'issue' AND source_id = ?", iss.id);
    for (const ip of issParts) {
      await captureJobContext(repo, ip.job_id, ctx);
      await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, ip.id);
    }
  }
}

async function applyMoves(repo, targetJob, items, ctx) {
  await captureJobContext(repo, targetJob.id, ctx);
  const counts = {
    daily_work: 0,
    parts: 0,
    mrns: 0,
    mrn_lines: 0,
    issues: 0,
    oil_issues: 0,
    general_issues: 0,
  };

  for (const id of items.daily_work) {
    const row = await repo.get('SELECT * FROM job_daily_work WHERE id = ?', id);
    if (!row) throw httpError(404, `Daily work entry #${id} not found`);
    await captureJobContext(repo, row.job_id, ctx);
    addBucket(ctx.buckets, row.asset_id, row.work_date);
    addBucket(ctx.buckets, targetJob.asset_id, row.work_date);
    addWorkMonth(ctx.workMonths, row.work_date);

    if (Number(row.job_id) !== Number(targetJob.id)) {
      await repo.run(
        'UPDATE job_daily_work SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
        targetJob.id, targetJob.asset_id || null, id
      );
      counts.daily_work++;
    }
  }

  for (const id of items.parts) {
    const part = await repo.get('SELECT * FROM job_parts WHERE id = ?', id);
    if (!part) throw httpError(404, `Part line #${id} not found`);
    const oldJobId = part.job_id;
    await captureJobContext(repo, oldJobId, ctx);

    if (Number(oldJobId) !== Number(targetJob.id)) {
      await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, id);
      counts.parts++;
    }

    if (part.source_type === 'issue' && part.source_id) {
      const iss = await repo.get('SELECT * FROM issues WHERE id = ?', part.source_id);
      if (iss) await syncIssueRecord(repo, iss, targetJob, ctx);
    } else if (part.source_type === 'grn' && part.source_id) {
      await moveGrnLinks(repo, [part.source_id], oldJobId, targetJob, ctx);
    }

    if (part.mrn_line_id) {
      const ml = await repo.get('SELECT mrn_id FROM mrn_lines WHERE id = ?', part.mrn_line_id);
      if (ml) await maybeReassignMrn(repo, ml.mrn_id, oldJobId, targetJob, ctx);
    }
  }

  for (const mrnId of items.mrns) {
    const m = await repo.get('SELECT * FROM mrn WHERE id = ?', mrnId);
    if (!m) throw httpError(404, `MRN #${mrnId} not found`);
    const oldJobId = m.job_id;
    if (oldJobId) await captureJobContext(repo, oldJobId, ctx);
    addBucket(ctx.buckets, m.asset_id, m.req_date);
    addBucket(ctx.buckets, targetJob.asset_id, m.req_date);

    const lines = await repo.all('SELECT id FROM mrn_lines WHERE mrn_id = ?', mrnId);
    const lineIds = lines.map((l) => l.id);
    if (lineIds.length) {
      const lPh = lineIds.map(() => '?').join(',');
      const jpByLine = await repo.all(`SELECT * FROM job_parts WHERE mrn_line_id IN (${lPh})`, ...lineIds);
      for (const jp of jpByLine) {
        await captureJobContext(repo, jp.job_id, ctx);
        if (Number(jp.job_id) !== Number(targetJob.id)) {
          await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, jp.id);
        }
        if (jp.source_type === 'issue' && jp.source_id) {
          const iss = await repo.get('SELECT * FROM issues WHERE id = ?', jp.source_id);
          if (iss) await syncIssueRecord(repo, iss, targetJob, ctx);
        }
      }
      const grns = await repo.all(
        `SELECT id FROM grn WHERE mrn_id = ? OR mrn_line_id IN (${lPh})`,
        mrnId, ...lineIds
      );
      await moveGrnLinks(repo, grns.map((g) => g.id), oldJobId, targetJob, ctx);
    } else {
      const grns = await repo.all('SELECT id FROM grn WHERE mrn_id = ?', mrnId);
      await moveGrnLinks(repo, grns.map((g) => g.id), oldJobId, targetJob, ctx);
    }

    if (Number(oldJobId) !== Number(targetJob.id) || (targetJob.asset_id && Number(m.asset_id) !== Number(targetJob.asset_id))) {
      await repo.run(
        'UPDATE mrn SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
        targetJob.id, targetJob.asset_id || null, mrnId
      );
      counts.mrns++;
    }
  }

  for (const mlId of items.mrn_lines) {
    const ml = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', mlId);
    if (!ml) throw httpError(404, `MRN line #${mlId} not found`);
    const m = await repo.get('SELECT * FROM mrn WHERE id = ?', ml.mrn_id);
    const oldJobId = m ? m.job_id : null;
    if (oldJobId) await captureJobContext(repo, oldJobId, ctx);

    const jpByLine = await repo.all('SELECT * FROM job_parts WHERE mrn_line_id = ?', mlId);
    for (const jp of jpByLine) {
      await captureJobContext(repo, jp.job_id, ctx);
      if (Number(jp.job_id) !== Number(targetJob.id)) {
        await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, jp.id);
        counts.mrn_lines++;
      }
      if (jp.source_type === 'issue' && jp.source_id) {
        const iss = await repo.get('SELECT * FROM issues WHERE id = ?', jp.source_id);
        if (iss) await syncIssueRecord(repo, iss, targetJob, ctx);
      }
    }
    const grns = await repo.all('SELECT id FROM grn WHERE mrn_line_id = ?', mlId);
    await moveGrnLinks(repo, grns.map((g) => g.id), oldJobId, targetJob, ctx);

    if (m) {
      const totalLinesRow = await repo.get('SELECT COUNT(*) AS c FROM mrn_lines WHERE mrn_id = ?', m.id);
      if (Number(totalLinesRow?.c || 0) <= 1) {
        if (Number(m.job_id) !== Number(targetJob.id)) {
          await repo.run(
            'UPDATE mrn SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
            targetJob.id, targetJob.asset_id || null, m.id
          );
          if (!jpByLine.length) counts.mrn_lines++;
        }
      } else {
        await maybeReassignMrn(repo, m.id, oldJobId, targetJob, ctx);
      }
    }
  }

  const targetIsGeneral = isGeneralCard(targetJob);
  for (const issId of items.issues) {
    const iss = await repo.get('SELECT * FROM issues WHERE id = ?', issId);
    if (!iss) throw httpError(404, `Issue #${issId} not found`);
    const oldJobId = iss.job_id;
    await syncIssueRecord(repo, iss, targetJob, ctx);

    const issueParts = await repo.all("SELECT * FROM job_parts WHERE source_type = 'issue' AND source_id = ?", issId);
    if (issueParts.length) {
      for (const jp of issueParts) {
        await captureJobContext(repo, jp.job_id, ctx);
        await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, jp.id);
      }
    } else if (iss.grn_id && oldJobId) {
      const grnPart = await repo.get(
        "SELECT * FROM job_parts WHERE source_type = 'grn' AND source_id = ? AND job_id = ?",
        iss.grn_id, oldJobId
      );
      if (grnPart) {
        await captureJobContext(repo, grnPart.job_id, ctx);
        await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, grnPart.id);
      }
    } else if (!targetIsGeneral && !iss.service_id) {
      await repo.run(
        `INSERT INTO job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
         VALUES (?, 'issue', ?, ?, ?, ?, ?, FALSE)`,
        targetJob.id, iss.id, iss.mrn_line_id || null, iss.description, iss.qty || 1, iss.unit_price
      );
    }

    if (iss.mrn_line_id) {
      const ml = await repo.get('SELECT mrn_id FROM mrn_lines WHERE id = ?', iss.mrn_line_id);
      if (ml) await maybeReassignMrn(repo, ml.mrn_id, oldJobId, targetJob, ctx);
    }
    if (Number(oldJobId) !== Number(targetJob.id)) counts.issues++;
  }

  for (const slId of items.oil_issues) {
    const sl = await repo.get('SELECT * FROM stock_ledger WHERE id = ?', slId);
    if (!sl) throw httpError(404, `Oil ledger entry #${slId} not found`);
    await captureJobContext(repo, sl.job_id, ctx);
    addBucket(ctx.buckets, sl.asset_id, sl.txn_date);
    addBucket(ctx.buckets, targetJob.asset_id, sl.txn_date);

    if (Number(sl.job_id) !== Number(targetJob.id)) {
      await repo.run(
        'UPDATE stock_ledger SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
        targetJob.id, targetJob.asset_id || null, slId
      );
      counts.oil_issues++;
    }
    if (sl.source_issue_id) {
      const iss = await repo.get('SELECT * FROM issues WHERE id = ?', sl.source_issue_id);
      if (iss) await syncIssueRecord(repo, iss, targetJob, ctx);
      const issParts = await repo.all("SELECT * FROM job_parts WHERE source_type = 'issue' AND source_id = ?", sl.source_issue_id);
      for (const jp of issParts) {
        await captureJobContext(repo, jp.job_id, ctx);
        await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, jp.id);
      }
    }
  }

  for (const gitId of items.general_issues) {
    const git = await repo.get('SELECT * FROM general_item_txns WHERE id = ?', gitId);
    if (!git) throw httpError(404, `General item issue #${gitId} not found`);
    await captureJobContext(repo, git.job_id, ctx);
    addBucket(ctx.buckets, git.asset_id, git.txn_date);
    addBucket(ctx.buckets, targetJob.asset_id, git.txn_date);

    if (Number(git.job_id) !== Number(targetJob.id)) {
      await repo.run(
        'UPDATE general_item_txns SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?',
        targetJob.id, targetJob.asset_id || null, gitId
      );
      counts.general_issues++;
    }
    if (git.source_issue_id) {
      const iss = await repo.get('SELECT * FROM issues WHERE id = ?', git.source_issue_id);
      if (iss) await syncIssueRecord(repo, iss, targetJob, ctx);
      const issParts = await repo.all("SELECT * FROM job_parts WHERE source_type = 'issue' AND source_id = ?", git.source_issue_id);
      for (const jp of issParts) {
        await captureJobContext(repo, jp.job_id, ctx);
        await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', targetJob.id, jp.id);
      }
    }
  }

  return counts;
}

async function settleAfterAdminChanges(repo, ctx) {
  const affectedJobs = [];
  for (const jid of ctx.affectedJobs) {
    const job = await repo.get('SELECT id, job_no, status, asset_id FROM job_cards WHERE id = ?', jid);
    if (!job) continue;
    if (job.status === 'CLOSED') {
      await costing.snapshotJobCostAsync(repo, jid);
    } else {
      await costing.refreshJobTotalsAsync(repo, jid);
    }
    if (job.asset_id) {
      for (const b of await costing.vehicleMonthsForJobAsync(repo, jid, job.asset_id)) {
        ctx.buckets.set(`${b.assetId}:${b.year}-${String(b.month).padStart(2, '0')}`, b);
      }
    }
    affectedJobs.push(jid);
  }

  for (const b of ctx.buckets.values()) {
    await costing.recalcVehicleMonthAsync(repo, b.assetId, b.year, b.month);
  }
  for (const ym of ctx.workMonths) {
    await mechanics.syncJobLabourForMonthAsync(repo, ym);
  }

  return affectedJobs;
}

async function moveItemsToJobAsync(jobRepo, user, { targetJobId, items: rawItems, reason = null } = {}) {
  assertAdmin(user);
  const targetId = toInt(targetJobId);
  if (!targetId) throw httpError(400, 'Select a target job card');
  const { items, total } = normalizeItems(rawItems);
  if (!total) throw httpError(400, 'Select at least one item to move');

  const out = await jobRepo.tx(async (repo) => {
    const targetJob = await repo.get(`SELECT * FROM job_cards WHERE id = ?${repo.forUpdate}`, targetId);
    if (!targetJob) throw httpError(404, 'Target job card not found');

    const ctx = { affectedJobs: new Set(), capturedJobs: new Set(), buckets: new Map(), workMonths: new Set() };
    const moved = await applyMoves(repo, targetJob, items, ctx);
    const affectedJobs = await settleAfterAdminChanges(repo, ctx);

    await repo.audit({
      userId: user.id,
      entity: 'job_card',
      entityId: targetJob.id,
      action: 'admin_reassign_items',
      before: { source_jobs: [...ctx.affectedJobs].filter((id) => Number(id) !== Number(targetJob.id)) },
      after: { target_job_id: targetJob.id, job_id: targetJob.id, asset_id: targetJob.asset_id, moved, items },
      reason: reason || 'Admin reassigned items to job card',
    });

    return { ok: true, target_job_id: targetJob.id, moved, affected_jobs: affectedJobs };
  });

  for (const jid of out.affected_jobs) emitter.emit('job_updated', { job_id: jid, action: 'admin_interchange' });
  emitter.emit('dashboard_refresh', { reason: 'admin_interchange' });
  return out;
}

async function interchangeBetweenJobsAsync(jobRepo, user, { jobAId, jobBId, moveAToB, moveBToA, reason = null } = {}) {
  assertAdmin(user);
  const idA = toInt(jobAId);
  const idB = toInt(jobBId);
  if (!idA || !idB) throw httpError(400, 'Both job cards must be selected');
  if (idA === idB) throw httpError(400, 'Select two different job cards to interchange items');

  const normA = normalizeItems(moveAToB);
  const normB = normalizeItems(moveBToA);
  if (!normA.total && !normB.total) {
    throw httpError(400, 'Select at least one item to move or swap between the two job cards');
  }

  const out = await jobRepo.tx(async (repo) => {
    const [firstId, secondId] = idA < idB ? [idA, idB] : [idB, idA];
    const first = await repo.get(`SELECT * FROM job_cards WHERE id = ?${repo.forUpdate}`, firstId);
    const second = await repo.get(`SELECT * FROM job_cards WHERE id = ?${repo.forUpdate}`, secondId);
    const jobA = idA < idB ? first : second;
    const jobB = idA < idB ? second : first;
    if (!jobA) throw httpError(404, 'Source job card not found');
    if (!jobB) throw httpError(404, 'Partner job card not found');

    const ctx = { affectedJobs: new Set(), capturedJobs: new Set(), buckets: new Map(), workMonths: new Set() };
    await captureJobContext(repo, jobA.id, ctx);
    await captureJobContext(repo, jobB.id, ctx);
    const zero = { daily_work: 0, parts: 0, mrns: 0, mrn_lines: 0, issues: 0, oil_issues: 0, general_issues: 0 };
    const movedAToB = normA.total ? await applyMoves(repo, jobB, normA.items, ctx) : { ...zero };
    const movedBToA = normB.total ? await applyMoves(repo, jobA, normB.items, ctx) : { ...zero };
    const affectedJobs = await settleAfterAdminChanges(repo, ctx);

    await repo.audit({
      userId: user.id,
      entity: 'job_card',
      entityId: jobA.id,
      action: 'admin_interchange_items',
      before: { job_a_id: jobA.id, job_b_id: jobB.id },
      after: { job_a_id: jobA.id, job_b_id: jobB.id, job_id: jobA.id, asset_id: jobA.asset_id, moved_a_to_b: movedAToB, moved_b_to_a: movedBToA },
      reason: reason || `Admin interchanged items between ${jobA.job_no} and ${jobB.job_no}`,
    });

    return {
      ok: true,
      job_a_id: jobA.id,
      job_b_id: jobB.id,
      moved_a_to_b: movedAToB,
      moved_b_to_a: movedBToA,
      affected_jobs: affectedJobs,
    };
  });

  for (const jid of out.affected_jobs) emitter.emit('job_updated', { job_id: jid, action: 'admin_interchange' });
  emitter.emit('dashboard_refresh', { reason: 'admin_interchange' });
  return out;
}

module.exports = {
  assertAdmin,
  moveItemsToJobAsync,
  interchangeBetweenJobsAsync,
};
