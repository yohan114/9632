'use strict';

// ===========================================================================
// Partial close, full close and reopen requests (PostgreSQL 16+ async).
// ===========================================================================

const jobstate = require('./jobstate');
const costing = require('./costing');
const jobno = require('./jobno');

const bad = (msg, status = 400, extra = {}) => { const e = new Error(msg); e.status = status; e.extra = extra; return e; };
const today = () => new Date().toISOString().slice(0, 10);

async function setEnabledAsync(repo, on) {
  await repo.run(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    jobstate.PARTIAL_FLAG, on ? '1' : '0'
  );
  return jobstate.partialCloseEnabledAsync(repo);
}

async function workRecordedAsync(repo, job) {
  if (job.type === 'service') return job.flat_labour != null;
  return !!await repo.get('SELECT 1 x FROM job_daily_work WHERE job_id = ? LIMIT 1', job.id);
}

async function closeCheckAsync(repo, job) {
  const readiness = await costing.closureReadinessAsync(repo, job.id);
  if (readiness.ready) return { ok: true, readiness };
  const wasReopened = !!await repo.get('SELECT 1 v FROM job_reopens WHERE job_id = ? LIMIT 1', job.id);
  return { ok: await jobstate.partialCloseEnabledAsync(repo) ? wasReopened && !!job.is_historical : wasReopened, readiness };
}

async function closeGateAsync(repo, job) {
  const { ok, readiness } = await closeCheckAsync(repo, job);
  if (ok) return null;
  if (!await jobstate.partialCloseEnabledAsync(repo)) return { error: 'Job is not fully priced — cannot close', missing: readiness.missing };
  const n = readiness.missing.length;
  return {
    error: `Not ready to close fully — ${n} thing${n === 1 ? '' : 's'} still missing.`
      + (job.status === jobstate.PARTIAL ? '' : ' Partly close it instead, and close it fully once they are done.'),
    missing: readiness.missing,
  };
}

async function releaseVehicleAsync(repo, job) {
  if (!job.asset_id) return;
  if (await jobstate.openJobForAsync(repo, job.asset_id, { excludeJobId: job.id })) return;
  await repo.run("UPDATE assets SET status = 'active' WHERE id = ? AND status = 'under_repair'", job.asset_id);
}

async function partialCloseAsync(repo, job, { user, note = '', date = null, openNew = false, newJob = {}, fromStatuses = ['IN_PROGRESS', 'WORK_COMPLETE'] } = {}) {
  return repo.tx(async (repo) => {
    if (job) job = await repo.get('SELECT * FROM job_cards WHERE id = ?' + (repo.forUpdate || ''), job.id);
    if (!job) throw bad('Job not found', 404);
    if (job.status === jobstate.PARTIAL) throw bad(`${job.job_no} is already partly closed`, 409);
    if (!fromStatuses.includes(job.status)) {
      throw bad(`A ${job.status.replace(/_/g, ' ')} job cannot be partly closed — only one that is in progress or work complete`, 409);
    }
    const text = String(note || '').trim();
    if (text.length > 500) throw bad('The note is too long (500 characters at most)');

    if (!await workRecordedAsync(repo, job) && !text) {
      throw bad(job.type === 'service'
        ? 'No work is recorded on this job (the service labour is not set). Set it, or write why in the note.'
        : 'No work is recorded on this job (no daily work). Add it, or write why in the note.');
    }
    const readiness = await costing.closureReadinessAsync(repo, job.id);
    if (readiness.ready) throw bad('Nothing is outstanding on this job — close it fully instead.', 409);

    let newType = null;
    if (openNew) {
      if (!job.asset_id) throw bad('This job has no vehicle, so there is no new job to open for it', 400);
      if (!(await jobstate.capsForAsync(repo, user)).includes('jobs.create')) {
        throw bad('Opening a new job needs the permission "Open a new job card"', 403);
      }
      const guard = await jobstate.checkOneOpenJobAsync(repo, job.asset_id, { excludeJobId: job.id });
      if (!guard.ok) {
        throw bad(`The vehicle already has an open job (${guard.blocking.job_no}) — untick "Open a new job".`, 409, { blocking_job: guard.blocking });
      }
      newType = newJob.type === 'service' || newJob.type === 'repair' ? newJob.type : job.type;
    }

    const onDate = !!date;
    const day = onDate ? String(date).slice(0, 10) : null;
    let newJobId = null;
    if (onDate) {
      await repo.run(
        `UPDATE job_cards SET status = ?, partial_closed_at = ?, partial_closed_by = ?, partial_note = ?,
                completed_at = ?, original_completed_at = NULL, updated_at = ${repo.now()} WHERE id = ?`,
        jobstate.PARTIAL, day, user ? user.id : null, text || null, day, job.id
      );
    } else {
      await repo.run(
        `UPDATE job_cards SET status = ?, partial_closed_at = ${repo.now()}, partial_closed_by = ?, partial_note = ?,
                completed_at = COALESCE(original_completed_at, ${repo.now()}), updated_at = ${repo.now()} WHERE id = ?`,
        jobstate.PARTIAL, user ? user.id : null, text || null, job.id
      );
    }
    await repo.run(`UPDATE job_reopens SET reclosed_at = ${repo.now()} WHERE job_id = ? AND reclosed_at IS NULL`, job.id);
    await costing.refreshJobTotalsAsync(repo, job.id);
    await releaseVehicleAsync(repo, job);
    if (openNew) {
      const desc = String(newJob.description || '').trim() || `Continued from ${job.job_no}${job.description ? `: ${job.description}` : ''}`;
      const inserted = await repo.run(
        `INSERT INTO job_cards (job_no, asset_id, project_id, site, type, description, status, requested_by, requested_by_user, continues_job_id, workshop_id, job_request_id)
         VALUES (?, ?, ?, ?, ?, ?, 'REQUESTED', ?, ?, ?, ?, ?)`,
        await jobno.nextJobNoAsync(repo, newType), job.asset_id, job.project_id || null, job.site || null, newType, desc.slice(0, 500),
        (user && (user.fullName || user.username)) || null, user ? user.id : null, job.id, job.workshop_id || null,
        job.job_request_id || null
      );
      newJobId = inserted.lastInsertRowid;
    }
    return { job: await repo.get('SELECT * FROM job_cards WHERE id = ?', job.id), newJobId, missing: readiness.missing };
  });
}

async function applyReopenAsync(repo, job, { userId, reason }) {
  await repo.run(
    `INSERT INTO job_reopens (job_id, reopened_by, reason, prev_status, prev_completed_at, prev_closed_at, prev_total_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    job.id, userId || null, String(reason).trim(), job.status, job.completed_at, job.closed_at, job.total_cost
  );

  await repo.run(
    `UPDATE job_cards
        SET status = 'IN_PROGRESS', started_at = COALESCE(started_at, CAST(${repo.now()} AS TEXT)),
            original_completed_at = COALESCE(original_completed_at, completed_at),
            completed_at = NULL, closed_at = NULL,
            partial_closed_at = NULL, partial_closed_by = NULL, partial_note = NULL,
            updated_at = ${repo.now()}
      WHERE id = ?`,
    job.id
  );
  if (repo && repo.client === 'postgres' && repo.rawDb && typeof repo.schema === 'string') {
    const CanonicalCostingService = require('../services/costing/CanonicalCostingService');
    await CanonicalCostingService.clearJobCostSnapshot(repo.rawDb, repo.schema, job.id, {
      reason: 'reopen_cleared',
      alreadyLocked: true,
    });
  }
  if (job.asset_id) await repo.run("UPDATE assets SET status = 'under_repair' WHERE id = ? AND status <> 'decommissioned'", job.asset_id);
}

async function reopenBlockerAsync(repo, job) {
  const guard = await jobstate.checkOneOpenJobAsync(repo, job.asset_id, { excludeJobId: job.id });
  if (guard.ok) return null;
  return { status: 409, error: `Cannot reopen — ${guard.blocking.job_no} is open for this vehicle. Finish or close it first.`, blocking_job: guard.blocking };
}

async function pendingForAsync(repo, jobId) {
  return (await repo.get("SELECT * FROM job_reopen_requests WHERE job_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", jobId)) || null;
}

async function requestReopenAsync(repo, job, { userId, reason }) {
  return repo.tx(async (repo) => {
    if (job) job = await repo.get('SELECT * FROM job_cards WHERE id = ?' + (repo.forUpdate || ''), job.id);
    if (!job) throw bad('Job not found', 404);
    if (!jobstate.REOPENABLE.includes(job.status)) throw bad(`Only a partly closed or closed job can be reopened (${job.job_no} is ${job.status})`, 409);
    const why = String(reason == null ? '' : reason).trim();
    if (!why) throw bad('Give the reason for reopening');
    if (why.length > 500) throw bad('The reason is too long (500 characters at most)');
    const open = await pendingForAsync(repo, job.id);
    if (open) throw bad(`A reopen of ${job.job_no} has already been asked for — it is waiting for approval`, 409);
    const id = (await repo.run('INSERT INTO job_reopen_requests (job_id, requested_by, reason) VALUES (?, ?, ?)', job.id, userId || null, why)).lastInsertRowid;
    return repo.get('SELECT * FROM job_reopen_requests WHERE id = ?', id);
  });
}

async function decideReopenAsync(repo, requestId, { user, approve, note, isAdmin = false }) {
  return repo.tx(async (repo) => {
    const r = await repo.get('SELECT * FROM job_reopen_requests WHERE id = ?' + (repo.forUpdate || ''), requestId);
    if (!r) throw bad('Reopen request not found', 404);
    if (r.status !== 'pending') throw bad(`This request was already ${r.status}`, 409);
    if (r.requested_by && user && r.requested_by === user.id && !isAdmin) {
      throw bad('You asked for this reopen, so somebody else has to approve or refuse it.', 403);
    }
    const text = String(note == null ? '' : note).trim();
    if (text.length > 500) throw bad('The note is too long (500 characters at most)');
    const job = await repo.get('SELECT * FROM job_cards WHERE id = ?' + (approve ? repo.forUpdate || '' : ''), r.job_id);
    if (!approve) {
      if (!text) throw bad('Say why the reopen is refused');
      await repo.run(
        `UPDATE job_reopen_requests SET status = 'refused', decided_by = ?, decided_at = ${repo.now()}, decision_note = ? WHERE id = ?`,
        user ? user.id : null, text, r.id
      );
      return { request: await repo.get('SELECT * FROM job_reopen_requests WHERE id = ?', r.id), job };
    }
    if (!job || !jobstate.REOPENABLE.includes(job.status)) throw bad(`${job ? job.job_no : 'The job'} is no longer closed — nothing to reopen`, 409);
    if (job.status === 'CLOSED' && !isAdmin) {
      throw bad('Only an administrator may reopen a closed job', 403);
    }
    const blocked = await reopenBlockerAsync(repo, job);
    if (blocked) throw bad(blocked.error, blocked.status, { blocking_job: blocked.blocking_job });
    await applyReopenAsync(repo, job, { userId: user ? user.id : null, reason: `${r.reason} (request #${r.id})` });
    await repo.run(
      `UPDATE job_reopen_requests SET status = 'approved', decided_by = ?, decided_at = ${repo.now()}, decision_note = ? WHERE id = ?`,
      user ? user.id : null, text || null, r.id
    );
    return { request: await repo.get('SELECT * FROM job_reopen_requests WHERE id = ?', r.id), job: await repo.get('SELECT * FROM job_cards WHERE id = ?', job.id), before: job };
  });
}

async function pendingRequestsAsync(repo, { excludeRequester = null, workshopId = null } = {}) {
  const params = [];
  const inWs = jobstate.workshopIn('j.workshop_id', workshopId);
  if (excludeRequester) params.push(excludeRequester);
  params.push(...inWs.params);
  return repo.all(
    `SELECT r.id, r.job_id, r.reason, r.requested_at, r.requested_by, u.username AS requested_by_name,
            j.job_no, j.status AS job_status, j.description, j.workshop_id,
            a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec
       FROM job_reopen_requests r
       JOIN job_cards j ON j.id = r.job_id
       LEFT JOIN users u ON u.id = r.requested_by
       LEFT JOIN assets a ON a.id = j.asset_id
      WHERE r.status = 'pending' ${excludeRequester ? 'AND COALESCE(r.requested_by, 0) <> ?' : ''}
        ${inWs.sql}
      ORDER BY r.id DESC LIMIT 50`,
    ...params
  );
}

async function requestsForAsync(repo, jobId) {
  return repo.all(
    `SELECT r.*, u.username AS requested_by_name, d.username AS decided_by_name
       FROM job_reopen_requests r
       LEFT JOIN users u ON u.id = r.requested_by
       LEFT JOIN users d ON d.id = r.decided_by
      WHERE r.job_id = ? ORDER BY r.id DESC`,
    jobId
  );
}

module.exports = {
  setEnabledAsync,
  workRecordedAsync,
  closeCheckAsync,
  closeGateAsync,
  releaseVehicleAsync,
  partialCloseAsync,
  applyReopenAsync,
  reopenBlockerAsync,
  pendingForAsync,
  requestReopenAsync,
  decideReopenAsync,
  pendingRequestsAsync,
  requestsForAsync,
  today,
};
