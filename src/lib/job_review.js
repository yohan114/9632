'use strict';

// ===========================================================================
// Stuck job cards review (PostgreSQL 16+ async).
// ===========================================================================

const jobstate = require('./jobstate');
const costing = require('./costing');

const STALE_DAYS = 90;
const DAY = 86400000;
const today = () => new Date().toISOString().slice(0, 10);

const CONTAINER_SQL = `(j.asset_id IS NULL
   OR COALESCE(j.legacy_ref, '') IN ('general-workshop')
   OR COALESCE(j.legacy_ref, '') LIKE 'general-workshop:%'
   OR COALESCE(j.legacy_ref, '') LIKE 'auto-container%'
   OR COALESCE(j.description, '') LIKE 'Stores materials%'
   OR COALESCE(j.description, '') LIKE 'auto-created container%')`;

function periodFromJobNo(jobNo) {
  const m = String(jobNo || '').match(/^(\d{4})\/(\d{1,2})\//);
  if (!m) return null;
  const month = Number(m[2]);
  return month >= 1 && month <= 12 ? `${m[1]}-${String(month).padStart(2, '0')}-01` : null;
}

function describe(r, now = today()) {
  const own = r.is_historical ? (periodFromJobNo(r.job_no) || String(r.requested_at || '').slice(0, 10))
    : String(r.requested_at || '').slice(0, 10);
  const lastActivity = [r.last_dw, r.last_mrn, r.last_issue, r.last_oil, r.last_general].filter(Boolean).sort().pop() || null;
  const ref = [own, lastActivity].filter(Boolean).sort().pop() || own;
  const ageDays = ref ? Math.floor((Date.parse(now) - Date.parse(ref)) / DAY) : null;
  const activity = Number(r.daily_work || 0) + Number(r.parts || 0) + Number(r.mrns || 0) + Number(r.issues || 0) + Number(r.oil || 0) + Number(r.general || 0);
  const hasActivity = activity > 0 || (Number(r.total_cost) || 0) > 0;
  let suggestion = 'keep';
  if (ageDays != null && ageDays > STALE_DAYS) suggestion = hasActivity ? 'close' : 'reject';
  const closeDate = suggestion === 'close' ? (lastActivity || own) : null;
  return {
    id: r.id,
    job_no: r.job_no,
    imported: !!r.is_historical,
    description: r.description,
    vehicle: r.asset_code || r.asset_reg || null,
    asset_id: r.asset_id,
    period: own,
    last_activity: lastActivity,
    age_days: ageDays,
    activity: { daily_work: Number(r.daily_work || 0), parts: Number(r.parts || 0), mrns: Number(r.mrns || 0), issues: Number(r.issues || 0), oil: Number(r.oil || 0), general: Number(r.general || 0) },
    total_cost: Number(r.total_cost) || 0,
    suggestion,
    preselected: suggestion === 'reject',
    close_date: closeDate,
    report_month: closeDate ? closeDate.slice(0, 7) : null,
  };
}

const ACTIVITY_COLS = `(SELECT COUNT(*) FROM job_daily_work w WHERE w.job_id = j.id) daily_work,
           (SELECT COUNT(*) FROM job_parts p WHERE p.job_id = j.id) parts,
           (SELECT COUNT(*) FROM mrn m WHERE m.job_id = j.id) mrns,
           (SELECT COUNT(*) FROM issues i WHERE i.job_id = j.id) issues,
           (SELECT COUNT(*) FROM stock_ledger l WHERE l.job_id = j.id) oil,
           (SELECT COUNT(*) FROM general_item_txns g WHERE g.job_id = j.id) general,
           (SELECT MAX(w.work_date) FROM job_daily_work w WHERE w.job_id = j.id) last_dw,
           (SELECT MAX(substr(CAST(m.req_date AS TEXT), 1, 10)) FROM mrn m WHERE m.job_id = j.id) last_mrn,
           (SELECT MAX(substr(CAST(i.issue_date AS TEXT), 1, 10)) FROM issues i WHERE i.job_id = j.id) last_issue,
           (SELECT MAX(substr(CAST(l.txn_date AS TEXT), 1, 10)) FROM stock_ledger l WHERE l.job_id = j.id) last_oil,
           (SELECT MAX(substr(CAST(g.txn_date AS TEXT), 1, 10)) FROM general_item_txns g WHERE g.job_id = j.id) last_general`;

const isStuck = (r, now) => describe(r, now).suggestion !== 'keep';
const fail = (msg, extra) => { const e = new Error(msg); e.status = 400; if (extra) e.extra = extra; throw e; };

async function listStuckAsync(repo, { now, workshopId = null } = {}) {
  const inWs = jobstate.workshopIn('j.workshop_id', workshopId);
  const rows = await repo.all(
    `SELECT j.id, j.job_no, j.is_historical, j.description, j.asset_id, j.requested_at,
            COALESCE(j.total_cost, 0) total_cost, a.code asset_code, a.registration asset_reg,
            ${ACTIVITY_COLS}
       FROM job_cards j LEFT JOIN assets a ON a.id = j.asset_id
      WHERE j.status = 'REQUESTED' AND NOT ${CONTAINER_SQL} ${inWs.sql}
      ORDER BY j.job_no`,
    ...inWs.params
  );
  const cards = rows.map((r) => describe(r, now));
  const counts = { reject: 0, close: 0, keep: 0 };
  for (const c of cards) counts[c.suggestion]++;
  return {
    stale_days: STALE_DAYS,
    total: cards.length,
    counts,
    cards,
    duplicate_vehicles: await jobstate.duplicateOpenJobsAsync(repo, { workshopId }),
  };
}

async function applyReviewAsync(repo, actions, { userId, user = null, reason, approvalRole = 'transport_manager' }) {
  if (!Array.isArray(actions) || !actions.length) fail('Choose at least one card.');
  const why = String(reason || '').trim();
  if (why.length < 5) fail('Say why (a few words) — it goes on every card changed.');
  const problems = [];
  const plan = [];
  const seen = new Set();
  for (const a of actions) {
    const id = Number(a && a.job_id);
    if (!id || seen.has(id)) { problems.push(`job ${a && a.job_id}: missing or repeated`); continue; }
    seen.add(id);
    const job = await repo.get(`SELECT j.* FROM job_cards j WHERE j.id = ? AND NOT ${CONTAINER_SQL}${repo.forUpdate}`, id);
    if (!job) { problems.push(`job ${id}: not found, or a container card`); continue; }
    if (job.status !== 'REQUESTED') { problems.push(`${job.job_no}: is ${job.status}, not REQUESTED — left alone`); continue; }
    if (a.action === 'reject') { plan.push({ job, action: 'reject' }); continue; }
    if (a.action === 'close') {
      const d = String(a.close_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) { problems.push(`${job.job_no}: needs a close date`); continue; }
      if (d > today()) { problems.push(`${job.job_no}: close date is in the future`); continue; }
      if (user) {
        const limits = require('./approval_limits');
        const within = await limits.checkAsync(repo, user, 'job_close', await limits.jobValueAsync(repo, id));
        if (!within.ok) { problems.push(`${job.job_no}: costs ${limits.rs(within.value)}, above your limit of ${limits.rs(within.limit)}`); continue; }
      }
      plan.push({ job, action: 'close', date: d });
      continue;
    }
    problems.push(`${job.job_no}: unknown action "${a.action}"`);
  }
  if (problems.length) fail(`Nothing was changed — ${problems.length} problem(s): ${problems.slice(0, 5).join('; ')}`, { problems });

  const done = { rejected: 0, closed: 0, jobs: [] };
  for (const { job, action, date } of plan) {
    if (action === 'reject') {
      await repo.run(`UPDATE job_cards SET status = 'REJECTED', updated_at = ${repo.now()} WHERE id = ?`, job.id);
      await repo.run(
        `INSERT INTO job_approvals (job_id, role, approver_id, decision, reason) VALUES (?, ?, ?, 'rejected', ?)`,
        job.id, approvalRole, userId, `Not carried out — ${why}`
      );
      done.rejected++;
    } else {
      await repo.run(
        `UPDATE job_cards SET status = 'CLOSED', completed_at = ?, closed_at = ?, original_completed_at = NULL,
                updated_at = ${repo.now()} WHERE id = ?`,
        date, date, job.id
      );
      await repo.run(`UPDATE job_reopens SET reclosed_at = ${repo.now()} WHERE job_id = ? AND reclosed_at IS NULL`, job.id);
      await costing.snapshotJobCostAsync(repo, job.id);
      done.closed++;
    }
    await require('./job_close').releaseVehicleAsync(repo, job);
    done.jobs.push({ id: job.id, job_no: job.job_no, action, date: date || null });
  }
  return done;
}

module.exports = {
  listStuckAsync,
  applyReviewAsync,
  periodFromJobNo,
  isStuck,
  ACTIVITY_COLS,
  CONTAINER_SQL,
  STALE_DAYS,
  _describe: describe,
};
