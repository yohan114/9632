'use strict';

const express = require('express');
const multer = require('multer');
const jobCardsRepo = require('../db/repos/jobCardsRepo');
const { requireAuth, requireCap, hasCap } = require('../lib/auth');
const { isAdmin, activeDelegations } = require('../lib/access_async');
const legacy = (load) => new Proxy({}, { get: (_target, key) => load()[key] });
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const mechanics = require('../lib/mechanics');
const jobstate = require('../lib/jobstate');
const closeLib = require('../lib/job_close');
const approvalLimits = require('../lib/approval_limits');
const attendance = legacy(() => require('../lib/attendance'));
const costing = require('../lib/costing');
const jobno = require('../lib/jobno');
const workshops = legacy(() => require('../lib/workshops'));
const scope = legacy(() => require('../lib/scope'));
const emitter = require('../lib/emitter');
const standIn = legacy(() => require('../lib/stand_in'));
const adminInterchange = legacy(() => require('../lib/admin_interchange'));
const siteAttribution = legacy(() => require('../lib/site_attribution'));
const jobInspections = require('../lib/job_inspections');
const { validate, z } = require('../middleware/validate');
const jobIdValidation = validate({ params: z.object({ id: z.coerce.number().int().positive() }) });
const transitionValidation = validate({ params: z.object({ id: z.coerce.number().int().positive() }), body: z.object({ to: z.string().trim().min(1).max(40), reason: z.string().max(2000).nullable().optional() }).passthrough() });

const router = express.Router();

const INSPECTION_WRITE_CAPS = [
  'jobs.dailywork',
  'jobs.edit',
  'jobs.start',
  'jobs.complete',
  'jobs.assign_workshop',
  'jobs.create',
  'jobs.parts',
  'jobs.field',
  'fabrication.open_card',
];

const inspectionUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: jobInspections.MAX_PHOTO_BYTES, files: 12 },
});

function parseInspectionMultipart(fieldName = 'photos') {
  const handler = fieldName === 'photo'
    ? inspectionUpload.single('photo')
    : inspectionUpload.fields([
        { name: 'photos', maxCount: 12 },
        { name: 'photo', maxCount: 1 },
      ]);
  return (req, res, next) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.includes('multipart/form-data')) return next();
    handler(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: `Image is too large. Maximum allowed size is ${Math.round(jobInspections.MAX_PHOTO_BYTES / (1024 * 1024))} MB per photo.`,
        });
      }
      if (err.code === 'LIMIT_FILE_COUNT') {
        return res.status(400).json({ error: 'Too many photos uploaded at once (maximum 12 per request).' });
      }
      return res.status(400).json({ error: err.message || 'Invalid multipart upload' });
    });
  };
}

// Stage 3 & Site Workshops: reading across workshops is permitted with jobs.view_other_workshops;
// writing to another workshop's card is always refused.
router.use(asyncHandler(async (req, _res, next) => {
  req.jobRepo = await jobCardsRepo.forUser(req.user);
  next();
}));

router.param('id', (req, res, next, id) => {
  if (req.jobRepo.client === 'sqlite') return scope.jobReadParam(req, res, next, id);
  return asyncHandler(async () => {
    if (!/^\d+$/.test(id)) return res.status(404).json({ error: 'Job not found' });
    const job = await req.jobRepo.get('SELECT type FROM job_cards WHERE id = ?', id);
    if (job?.type === 'fabrication' && !isAdmin(req.user) && !hasCap(req.user, 'fabrication.view', 'fabrication.issue_target')) {
      return res.status(404).json({ error: 'Job not found' });
    }
    next();
  })(req, res, next);
});

const mustOwn = asyncHandler(async (req, res, next) => {
  if (req.jobRepo.client === 'sqlite') {
    const no = scope.jobRefusal(req.user, toInt(req.params.id));
    if (no) return res.status(403).json(no);
  }
  next();
});

function sendMutation(res, result) {
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  return res.status(result.status || 200).json(result.body);
}

function notifyJob(id, action, status) {
  emitter.notify('job_card', action, { id });
  emitter.emit('job_updated', { job_id: id, action, status });
  emitter.emit('dashboard_refresh', { reason: `job_${action}`, status });
}

// Order by the job number itself — YYYY/M/(R|S)/seq — newest first: year, then month,
// then the sequence number (xxx), all compared numerically (so 12 > 6 and 383 > 59).
const JOB_NO_ORDER = `
  CAST(substr(j.job_no, 1, instr(j.job_no, '/') - 1) AS INTEGER) DESC,
  CAST(substr(substr(j.job_no, instr(j.job_no, '/') + 1), 1,
              instr(substr(j.job_no, instr(j.job_no, '/') + 1), '/') - 1) AS INTEGER) DESC,
  CAST(substr(j.job_no, instr(j.job_no, '/R/') + instr(j.job_no, '/S/') + 3) AS INTEGER) DESC,
  j.id DESC`;
// ---- helpers --------------------------------------------------------------

function loadJobAsync(repo, id) {
  return repo.get(
    `SELECT j.*, a.code AS asset_code, a.code_norm AS asset_code_norm,
            a.registration AS asset_reg, a.ec_code AS asset_ec,
            p.name AS project_name, w.code AS workshop_code, w.name AS workshop_name,
            r.jr_no AS jr_no
       FROM job_cards j
       LEFT JOIN assets a ON a.id = j.asset_id
       LEFT JOIN projects p ON p.id = j.project_id
       LEFT JOIN workshops w ON w.id = j.workshop_id
       LEFT JOIN job_requests r ON r.id = j.job_request_id
      WHERE j.id = ?`,
    id
  );
}

// The only two kinds of card. The letter in the job number (…/R/… or …/S/…) is set from this
// at creation and is never rewritten afterwards — the number is what is printed on the
// paperwork, so it stays put and a later type change is reported as a mismatch instead.
const JOB_TYPES = ['repair', 'service', 'fabrication'];


// ---- list / create --------------------------------------------------------

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const pg = repo.client === 'postgres';
    const year = pg ? "split_part(j.job_no, '/', 1)" : "substr(j.job_no, 1, instr(j.job_no, '/') - 1)";
    const month = pg ? "CASE WHEN split_part(j.job_no, '/', 2) ~ '^[0-9]{1,2}$' THEN split_part(j.job_no, '/', 2)::integer END" : "CAST(substr(substr(j.job_no, instr(j.job_no, '/') + 1), 1, instr(substr(j.job_no, instr(j.job_no, '/') + 1), '/') - 1) AS INTEGER)";
    const order = pg ? `${year} DESC, ${month} DESC NULLS LAST,
      CASE WHEN split_part(j.job_no, '/', 4) ~ '^[0-9]{1,15}$' THEN split_part(j.job_no, '/', 4)::bigint END DESC NULLS LAST, j.id DESC` : JOB_NO_ORDER;
    const clauses = [];
    const params = [];
    for (const f of ['status', 'type', 'severity']) {
      if (req.query[f]) {
        // Several at once, comma separated (the Job Cards Monitor links "waiting to start" this way).
        const v = String(req.query[f]).split(',').map((x) => x.trim()).filter(Boolean);
        clauses.push(v.length > 1 ? `j.${f} IN (${v.map(() => '?').join(',')})` : `j.${f} = ?`);
        params.push(...v);
      }
    }
    if (req.query.asset_id) {
      clauses.push('j.asset_id = ?');
      params.push(toInt(req.query.asset_id));
    }
    if (req.query.project_id) {
      clauses.push('j.project_id = ?');
      params.push(toInt(req.query.project_id));
    }
    // Stage 3 & Site Workshops: readFilter permits viewing across workshops if capability held;
    // req.query.mine=1 or req.query.mine_only=1 restricts to user's own workshop.
    const own = pg ? {} : (req.query.mine === '1' || req.query.mine_only === '1')
      ? scope.filter(req.user, 'j.workshop_id')
      : scope.readFilter(req.user, 'j.workshop_id', 'job');
    if (own.sql) { clauses.push(own.sql); params.push(...own.params); }
    // Which workshop does the repair (multi-site Stage 2).
    if (req.query.workshop_id) {
      clauses.push('j.workshop_id = ?');
      params.push(toInt(req.query.workshop_id));
    }
    // Only currently-open job cards (for pickers that log against an active job).
    if (req.query.open === '1') clauses.push(jobstate.openSql('j'));

    // Fabrication visibility isolation:
    const canViewFab = isAdmin(req.user) || hasCap(req.user, 'fabrication.view');
    const isIssuePicker = (req.query.open === '1' || req.query.for_issue === '1' || req.query.picker === '1') && hasCap(req.user, 'fabrication.issue_target');
    if (!canViewFab && !isIssuePicker) {
      clauses.push("j.type <> 'fabrication'");
    }
    // Free-text search across job number, vehicle and references. A vehicle the
    // user types (e.g. "LO-5981") may live in the asset's canonical code, its
    // registration, its ec_code, or only as an alias — so we check them all, plus
    // a normalised form (letters+digits only) so "LO 5981"/"lo-5981" also match.
    // LIKE is case-insensitive for ASCII in SQLite.
    if (req.query.q && String(req.query.q).trim()) {
      const raw = String(req.query.q).trim();
      const like = '%' + raw + '%';
      const normq = raw.replace(/[^a-z0-9]/gi, '').toUpperCase();
      const ors = ['j.job_no LIKE ?', 'a.code LIKE ?', 'a.registration LIKE ?', 'a.ec_code LIKE ?', 'j.ref LIKE ?', 'j.legacy_ref LIKE ?'];
      params.push(like, like, like, like, like, like);
      if (normq) {
        const normLike = '%' + normq + '%';
        ors.push('a.code_norm LIKE ?');
        params.push(normLike);
        ors.push('j.asset_id IN (SELECT asset_id FROM asset_aliases WHERE asset_id IS NOT NULL AND (raw_text LIKE ? OR raw_norm LIKE ?))');
        params.push(like, normLike);
      } else {
        ors.push('j.asset_id IN (SELECT asset_id FROM asset_aliases WHERE asset_id IS NOT NULL AND raw_text LIKE ?)');
        params.push(like);
      }
      clauses.push('(' + ors.join(' OR ').replace(/\bLIKE\b/g, pg ? 'ILIKE' : 'LIKE') + ')');
    }
    // Date filters on the job date. requested_at is stored 'YYYY-MM-DD…' for both
    // imported history and live jobs, so substr() slices the year / month out.
    // Filter by the YEAR and MONTH encoded in the job number (YYYY/M/…), matching the sort.
    if (req.query.year) {
      clauses.push(`${year} = ?`);
      params.push(String(req.query.year));
    }
    if (req.query.month) {
      clauses.push(`${month} = ?`);
      params.push(toInt(req.query.month));
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const limit = toInt(req.query.limit, 500);
    const cols = `j.id, j.job_no, j.type, j.severity, j.status, j.description,
              j.total_cost, j.material_cost, j.labour_cost, j.requested_at, j.closed_at, j.completed_at, j.field, j.breakdown, j.working_at,
              j.asset_id, j.workshop_id, w.code AS workshop_code,
              a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name`;
    const from = `FROM job_cards j
         LEFT JOIN assets a ON a.id = j.asset_id
         LEFT JOIN projects p ON p.id = j.project_id
         LEFT JOIN workshops w ON w.id = j.workshop_id`;

    // One row per machine, for the pickers. A vehicle can be carrying two, three, even four
    // cards left open years apart, and offering all of them side by side just invites logging
    // today's work against a 2023 card. So we keep the newest card per asset and tell the
    // caller how many others exist, rather than hiding them silently.
    //
    // COALESCE(asset_id, -id), never asset_id alone: SQLite treats NULLs as equal inside a
    // partition, which would fold every container/general card (no asset) into one row.
    // The window runs over the ALREADY-FILTERED set, so typing an old job number in full
    // still finds that exact card — the collapse only ever applies within one search.
    const rows = req.query.one_per_asset === '1'
      ? await repo.all(
        `SELECT * FROM (
            SELECT ${cols},
                   ROW_NUMBER() OVER (PARTITION BY COALESCE(j.asset_id, -j.id)
                                          ORDER BY ${order}) AS rn,
                   CASE WHEN j.asset_id IS NULL THEN 0 ELSE (
                     SELECT COUNT(*) - 1 FROM job_cards s
                      WHERE s.asset_id = j.asset_id
                        AND ${jobstate.openSql('s')}) END AS open_siblings
              ${from}
             ${where}) AS ranked
          WHERE rn = 1
          ORDER BY ${order.replace(/\bj\./g, '')}
          LIMIT ${limit}`,
        ...params
      )
      : await repo.all(
        `SELECT ${cols} ${from} ${where} ORDER BY ${order} LIMIT ${limit}`,
        ...params
      );
    for (const r of rows) {
      r.read_only = !pg && scope.isReadOnly(req.user, r.workshop_id);
      if (r.type === 'fabrication' && !canViewFab) {
        // Mask sensitive fields for storekeeper picker (fabrication.issue_target)
        r.total_cost = 0;
        r.material_cost = 0;
        r.labour_cost = 0;
        r.other_cost = 0;
        delete r.drawing_ref;
        delete r.drawing_path;
        delete r.drawing_filename;
        delete r.cost_centre;
      }
    }
    if (!pg && req.query.include_blockers === '1') {
      require('../lib/job_blockers').attachBlockersToCards(rows);
    }
    res.json(rows);
  })
);

// A job card is OPENED BY THE WORKSHOP, against a job request that has been through all three
// signatures: raised by the Transport Assistant Manager, certified by the Transport Manager,
// approved by the Operational Manager. There is no other way to raise one — the request IS the
// authority to spend, and a card without one has nothing behind it.
//
// The card's vehicle, work, type, severity and project are taken from the REQUEST, never from the
// body, so what the workshop opens cannot drift from what three people signed. The workshop chooses
// only what is its own to choose: which workshop does the repair, the site, a reference, and a note
// of its own underneath the requested work.
//
// It starts at APPROVED_OPERATIONS — both approval gates were passed on the request, and are
// mirrored onto the card's own trail — carrying the dates that were SIGNED rather than today's, so
// the card tells the truth about when it was cleared. `take_in` does the workshop's own next step
// (IN_WORKSHOP) in the same breath, for whoever holds that permission.
//
// The four insert paths that legitimately have no request are listed in db/index.js
// (jobCardNeedsRequest): breakdowns, the continuation card at partial close, the container cards
// and imported history. The rule lives here, in the route, so those keep working.
router.post(
  '/',
  requireAuth,
  requireCap('jobs.create', 'fabrication.open_card'),
  validate({ body: z.object({ job_request_id: z.coerce.number().int().positive().nullable().optional(), take_in: z.coerce.boolean().nullable().optional(), workshop_id: z.coerce.number().int().positive().nullable().optional() }).passthrough() }),
  asyncHandler(async (req, res) => {
    const result = await req.jobRepo.mutation(req, 'create', async (repo) => {
      const pg = repo.client === 'postgres';
      const reply = (status, body) => ({ status, body });
      // Lock the request before checking its reverse pointer. The yearly number is locked separately.
      const b = req.body;
      const jrId = toInt(b.job_request_id);
      if (!jrId) {
        return reply(400, {
          error: 'A job card is opened from an approved job request. Pick the request it is for.',
          needs_job_request: true,
        });
      }

      const jr = await repo.get(`SELECT * FROM job_requests WHERE id = ?${repo.forUpdate}`, jrId);
      if (!jr) return reply(404, { error: 'Job request not found' });

      // Fabrication open_card gate: only users holding fabrication.open_card may open a fabrication card
      if (jr.type === 'fabrication') {
        if (!hasCap(req.user, 'fabrication.open_card') && !isAdmin(req.user)) {
          return reply(403, { error: 'Permission denied: fabrication.open_card required to open a fabrication job card.' });
        }
      } else {
        if (!hasCap(req.user, 'jobs.create') && !isAdmin(req.user)) {
          return reply(403, { error: 'Permission denied: jobs.create required.' });
        }
      }

      // Stage 3: another workshop's request is out of reach, the same test the job request routes make.
      const outOfReach = pg ? null : scope.jobRequestRefusal(req.user, jrId);
      if (outOfReach) return reply(outOfReach.status || 403, outOfReach);
      if (jr.approval_status !== 'approved') {
        const waiting = {
          requested: 'it is still waiting for the Transport Manager to certify it',
          certified: 'it is still waiting for the Operational Manager to approve it',
          rejected: 'it was rejected',
        }[jr.approval_status] || `its approval status is "${jr.approval_status}"`;
        return reply(409, {
          error: `Job request ${jr.jr_no} cannot be opened as a job card yet — ${waiting}.`,
          approval_status: jr.approval_status,
        });
      }
      // Already opened: say which card, so the answer is a link rather than a second card.
      const already = jr.job_id ? await repo.get('SELECT id, job_no, status FROM job_cards WHERE id = ?', jr.job_id) : null;
      if (already) {
        return reply(409, {
          error: `Job request ${jr.jr_no} already has job card ${already.job_no}.`,
          job: already,
        });
      }
      // The vehicle is the master key — a card that points at nothing cannot roll a cost up to an
      // asset. An unresolved request names its vehicle only as text, waiting in the Alias Queue.
      if (!jr.asset_id && (jr.type !== 'fabrication' || (jr.work_target !== 'general' && jr.fabrication_kind !== 'new'))) {
        return reply(409, {
          error: `Job request ${jr.jr_no} has no vehicle linked yet — link its vehicle in the Alias Queue first.`,
          unlinked_asset: true,
        });
      }
      // One open card per vehicle. This is where the rule bites now: approving a request no longer
      // makes a card, so there is nothing to block until the workshop opens one.
      const guard = jr.asset_id ? await jobstate.checkOneOpenJobAsync(repo, jr.asset_id) : { ok: true };
      if (!guard.ok) return reply(409, { error: guard.error, blocking_job: guard.blocking });

      // The workshop that does the repair: the one chosen, else the request's own, else the opener's.
      const workshopId = pg ? (req.user.activeWorkshopId || req.user.workshop_id || jr.workshop_id) : b.workshop_id ? workshops.forNew(req.user, b.workshop_id)
        : (jr.workshop_id || workshops.forNew(req.user, null));
      if (pg && b.workshop_id && b.workshop_id !== workshopId) return reply(403, { error: 'Select the target workshop first' });
      // The workshop's own note goes UNDER the requested work, never over it.
      const note = String(b.note || '').trim();
      const description = note ? `${String(jr.description || '').trim()}\n\nWorkshop note: ${note}`.trim() : jr.description;
      const type = jr.type === 'service' ? 'service' : (jr.type === 'fabrication' ? 'fabrication' : 'repair');
      const takeIn = (b.take_in === true || b.take_in === 1 || b.take_in === '1') && hasCap(req.user, 'jobs.assign_workshop');

      const no = await jobno.nextJobNoAsync(repo, type);
      const reqDateVal = jr.req_date || new Date().toISOString().slice(0, 10);
      const project = pg && !jr.project_id && jr.asset_id ? await repo.get('SELECT project_id FROM assets WHERE id = ?', jr.asset_id) : null;
      const jcSiteAttr = pg ? { project_id: jr.project_id || project?.project_id || null,
        project_id_source: jr.project_id ? 'parent_jr' : (project?.project_id ? 'fallback_asset_current' : 'unassigned') } : siteAttribution.resolveSiteAtDate(jr.asset_id, reqDateVal, {
        explicitProjectId: toInt(b.project_id) || jr.project_id,
        jobRequestId: jr.id,
        siteText: b.site,
      });

      const info = await repo.run(
        `INSERT INTO job_cards (job_no, ref, asset_id, project_id, project_id_source, site, type, severity, description,
                                status, requested_by, requested_by_user, requested_at,
                                approved_transport_at, approved_ops_at, workshop_id, job_request_id, fabrication_kind, issue_store_location_id,
                                work_target, category, drawing_ref, drawing_path, drawing_filename, cost_centre, quantity_or_size, deliver_to,
                                driver_name, contact_no, meter_reading)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        no,
        b.ref || null,
        jr.asset_id,
        jcSiteAttr.project_id,
        jcSiteAttr.project_id_source,
        b.site || null,
        type,
        jr.severity === 'major' || jr.severity === 'minor' ? jr.severity : null,
        description,
        takeIn ? 'IN_WORKSHOP' : 'APPROVED_OPERATIONS',
        jr.requested_by,
        jr.requested_by_user,
        reqDateVal,
        jr.certified_at,
        jr.approved_at,
        workshopId,
        jr.id,
        jr.fabrication_kind || null,
        jr.issue_store_location_id || (type === 'fabrication' ? 1 : null),
        jr.work_target || 'vehicle',
        jr.category || null,
        jr.drawing_ref || null,
        jr.drawing_path || null,
        jr.drawing_filename || null,
        jr.cost_centre || null,
        jr.quantity_or_size || null,
        jr.deliver_to || null,
        jr.driver_name || null,
        jr.contact_no || null,
        jr.meter_reading || null
      );
      const jobId = info.lastInsertRowid;
      // Both approvals mirrored onto the card's own trail — they were given on the request, and
      // this is where anyone reading the card looks for them.
      const certRow = await repo.get(`SELECT approver_id FROM job_request_approvals WHERE job_request_id = ? AND stage = 'certify' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, jr.id);
      const appRow = await repo.get(`SELECT approver_id FROM job_request_approvals WHERE job_request_id = ? AND stage = 'approve' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, jr.id);
      await repo.run(`INSERT INTO job_approvals (job_id, role, approver_id, decision, reason) VALUES (?, 'transport_manager', ?, 'approved', ?)`,
        jobId, certRow ? certRow.approver_id : null, `Certified via Job Request ${jr.jr_no}${jr.certified_by ? ' by ' + jr.certified_by : ''}`);
      await repo.run(`INSERT INTO job_approvals (job_id, role, approver_id, decision, reason) VALUES (?, 'operational_manager', ?, 'approved', ?)`,
        jobId, appRow ? appRow.approver_id : null, `Approved via Job Request ${jr.jr_no}${jr.approved_by ? ' by ' + jr.approved_by : ''}`);
      // The reverse pointer the rest of the system reads (jobs_flow, the dashboard, the reports and
      // the printable request). Both are written here, together, so they cannot disagree.
      await repo.run('UPDATE job_requests SET job_id = ? WHERE id = ?', jobId, jr.id);

      await costing.refreshJobTotalsAsync(repo, jobId);
      await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: jobId, action: 'create',
        after: { job_no: no, workshop_id: workshopId, job_request_id: jr.id, jr_no: jr.jr_no, status: takeIn ? 'IN_WORKSHOP' : 'APPROVED_OPERATIONS' } });
      return reply(201, { job: await loadJobAsync(repo, jobId), request: await repo.get('SELECT id, jr_no FROM job_requests WHERE id = ?', jr.id) });
    });
    if (result.status === 201 && !result.replayed) notifyJob(result.body.job.id, 'create');
    return sendMutation(res, result);
  })
);

function actionWorkshopReach(repo, user) {
  if (repo.client === 'sqlite') return scope.reach(user);
  return user?.isAllSitesMode ? null : user?.activeWorkshopId ? [Number(user.activeWorkshopId)] : null;
}

async function actionJobRefusal(repo, user, id) {
  if (repo.client === 'sqlite') return scope.jobRefusal(user, id);
  const job = await repo.get('SELECT type FROM job_cards WHERE id = ?', id);
  if (job?.type === 'fabrication' && !isAdmin(user) && !hasCap(user, 'fabrication.view', 'fabrication.issue_target')) {
    return { error: 'Job not found', status: 404 };
  }
  return null;
}

function jobAction(action, work, onCommit) {
  return asyncHandler(async (req, res) => {
    const events = [];
    const result = await req.jobRepo.mutation(req, action, (repo) => work(req, {
      ...repo,
      async audit(entry) {
        await repo.audit(entry);
        if (entry.notify !== false) events.push(entry);
      },
    }));
    if (!result.replayed && result.status < 400) {
      for (const entry of events) {
        try {
          emitter.notify(entry.entity, entry.action, {
            id: entry.entityId ?? null, reason: entry.reason || null, actor_id: entry.userId ?? null,
            asset_id: entry.after?.asset_id, job_id: entry.after?.job_id,
          });
        } catch (_) { /* notifications are advisory */ }
      }
      if (onCommit) onCommit(req, result.body);
    }
    return sendMutation(res, result);
  });
}

const jobResult = (body, status = 200) => ({ status, body });
const jobError = (status, error) => jobResult({ error }, status);
const lockJobRow = (repo, id) => repo.get(`SELECT * FROM job_cards WHERE id = ?${repo.forUpdate}`, id);

function publishClose(req, body, action) {
  emitter.emit('job_updated', { job_id: toInt(req.params.id), action, status: body.status });
  emitter.emit('dashboard_refresh', { reason: 'job_transition', status: body.status });
}

// ---- vehicle conflicts ----------------------------------------------------
// Vehicles carrying more than one open card. These predate the one-open-card rule
// (which only stops NEW ones), so this is the backlog to work off. Registered
// before '/:id' so the literal path isn't swallowed by the param route.
router.get(
  '/duplicates',
  asyncHandler(async (req, res) => {
    const vehicles = await jobstate.duplicateOpenJobsAsync(req.jobRepo, { workshopId: actionWorkshopReach(req.jobRepo, req.user) });
    res.json({
      vehicles,
      vehicle_count: vehicles.length,
      job_count: vehicles.reduce((n, v) => n + v.open_count, 0),
    });
  })
);

// Stuck REQUESTED cards: the list with a suggestion for each, and applying what a person chose
// (src/lib/job_review.js). Nothing changes on its own. Registered before '/:id'.
router.get('/review/stuck', requireAuth, requireCap('jobs.triage'), asyncHandler(async (req, res) => {
  const workshopId = actionWorkshopReach(req.jobRepo, req.user);
  res.json(await require('../lib/job_review').listStuckAsync(req.jobRepo, { workshopId }));
}));

router.post('/review/apply', requireAuth, requireCap('jobs.triage'), validate({ body: z.object({ actions: z.array(z.object({ job_id: z.coerce.number().int().positive(), action: z.string().trim().min(1) }).passthrough()).min(1), reason: z.string().nullable().optional() }).passthrough() }), jobAction('review_apply', async (req, repo) => {
  const ids = [...new Set(req.body.actions.map(({ job_id }) => job_id))].sort((a, b) => a - b);
  for (const id of ids) {
    await lockJobRow(repo, id);
    const no = await actionJobRefusal(repo, req.user, id);
    if (no) return jobResult(no, no.status || 403);
  }
  let done;
  try {
    done = await require('../lib/job_review').applyReviewAsync(repo, req.body.actions, {
      userId: req.user.id, user: req.user, reason: req.body.reason,
      approvalRole: hasCap(req.user, 'jobs.approve_operations') ? 'operational_manager' : 'transport_manager' });
  } catch (e) {
    if (e.status === 400) return jobResult({ error: e.message, problems: (e.extra && e.extra.problems) || [] }, 400);
    throw e;
  }
  for (const j of done.jobs) {
    await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: j.id,
      action: j.action === 'reject' ? 'review_reject' : 'review_close',
      before: { status: 'REQUESTED' }, after: { status: j.action === 'reject' ? 'REJECTED' : 'CLOSED', completed_at: j.date },
      reason: req.body.reason, notify: false });
  }
  return jobResult(done);
}, () => emitter.emit('dashboard_refresh', { reason: 'job_review' })));

// Partial close and reopen requests: on or off (jobstate.partialCloseEnabled). Registered before '/:id'.
router.get('/close-settings', asyncHandler(async (req, res) => res.json({ partial_close_enabled: await jobstate.partialCloseEnabledAsync(req.jobRepo) })));
router.put('/close-settings', requireAuth, requireCap('jobs.settings'), jobAction('close_settings', async (req, repo) => {
  await repo.run(`INSERT INTO settings (key, value) VALUES (?, '0') ON CONFLICT (key) DO NOTHING`, jobstate.PARTIAL_FLAG);
  const row = await repo.get(`SELECT value FROM settings WHERE key = ?${repo.forUpdate}`, jobstate.PARTIAL_FLAG);
  const before = row.value === '1';
  const on = [true, 1, '1'].includes(req.body?.partial_close_enabled);
  await repo.run('UPDATE settings SET value = ? WHERE key = ?', on ? '1' : '0', jobstate.PARTIAL_FLAG);
  await repo.audit({ userId: req.user.id, entity: 'settings', action: 'partial_close_switch', before: { partial_close_enabled: before }, after: { partial_close_enabled: on } });
  return jobResult({ partial_close_enabled: on });
}));

// Reopen requests waiting for a decision (the job card shows its own; this is the queue).
router.get('/reopen-requests', requireAuth, requireCap('jobs.reopen'), asyncHandler(async (req, res) => {
  const workshopId = actionWorkshopReach(req.jobRepo, req.user);
  res.json(await closeLib.pendingRequestsAsync(req.jobRepo, { excludeRequester: isAdmin(req.user) ? null : req.user.id, workshopId }));
}));

router.post('/reopen-requests/:rid/:decision', requireAuth, requireCap('jobs.reopen'), validate({ params: z.object({ rid: z.coerce.number().int().positive(), decision: z.enum(['approve', 'refuse']) }), body: z.object({ note: z.string().max(2000).nullable().optional() }).passthrough() }), jobAction('reopen_decision', async (req, repo) => {
  const decision = req.params.decision;
  const asked = await repo.get('SELECT job_id FROM job_reopen_requests WHERE id = ?', req.params.rid);
  if (!asked) return jobError(404, 'Reopen request not found');
  await lockJobRow(repo, asked.job_id);
  const no = await actionJobRefusal(repo, req.user, asked.job_id);
  if (no) return jobResult(no, no.status || 403);
  let out;
  try {
    out = await closeLib.decideReopenAsync(repo, req.params.rid, { user: req.user, approve: decision === 'approve', note: (req.body || {}).note, isAdmin: isAdmin(req.user) });
  } catch (e) {
    if (e.status && e.extra && e.extra.blocking_job) return jobResult({ error: e.message, blocking_job: e.extra.blocking_job }, e.status);
    throw e;
  }
  const r = out.request;
  await repo.audit({ userId: req.user.id, entity: 'job_reopen_request', entityId: r.id, action: decision,
    after: { job_id: r.job_id, status: r.status }, reason: r.decision_note || null });
  if (decision === 'approve') {
    await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: r.job_id, action: 'transition',
      before: { status: out.before.status }, after: { status: 'IN_PROGRESS' }, reason: `Reopen request #${r.id}: ${r.reason}` });
  }
  return jobResult({ request: r, job: await loadJobAsync(repo, r.job_id) });
}, (req, body) => {
  if (req.params.decision !== 'approve') return;
  emitter.emit('job_updated', { job_id: body.request.job_id, action: 'transition', status: 'IN_PROGRESS' });
  emitter.emit('dashboard_refresh', { reason: 'job_transition', status: 'IN_PROGRESS' });
}));

// Is this vehicle free to take a new job card? Lets the UI warn before the form is
// filled in rather than failing on save.
router.get(
  '/open-for/:assetId',
  asyncHandler(async (req, res) => {
    const blocking = await jobstate.openJobForAsync(req.jobRepo, toInt(req.params.assetId));
    res.json({ blocked: !!blocking, blocking_job: blocking || null });
  })
);

// ---- System Admin: reassign & interchange daily work / materials ----------

router.get(
  '/admin/candidates',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!isAdmin(req.user)) return res.status(403).json({ error: 'Only System Admin can reassign or interchange job card items.' });
    const assetId = toInt(req.query.asset_id) || null;
    const excludeJobId = toInt(req.query.exclude_job_id) || null;
    const limit = Math.min(toInt(req.query.limit, 200), 500);
    const clauses = [];
    const params = [];
    if (excludeJobId) {
      clauses.push('j.id <> ?');
      params.push(excludeJobId);
    }
    if (req.query.q && String(req.query.q).trim()) {
      const raw = String(req.query.q).trim();
      const esc = (t) => t.replace(/[\\%_]/g, (c) => '\\' + c);
      const like = '%' + esc(raw) + '%';
      clauses.push(`(j.job_no LIKE ? ESCAPE '\\' OR j.description LIKE ? ESCAPE '\\' OR a.code LIKE ? ESCAPE '\\' OR a.registration LIKE ? ESCAPE '\\' OR a.ec_code LIKE ? ESCAPE '\\')`);
      params.push(like, like, like, like, like);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const order = req.jobRepo.client === 'postgres' ? `split_part(j.job_no, '/', 1) DESC,
      CASE WHEN split_part(j.job_no, '/', 2) ~ '^[0-9]{1,2}$' THEN split_part(j.job_no, '/', 2)::integer END DESC NULLS LAST,
      CASE WHEN split_part(j.job_no, '/', 4) ~ '^[0-9]{1,15}$' THEN split_part(j.job_no, '/', 4)::bigint END DESC NULLS LAST,
      j.id DESC` : JOB_NO_ORDER;
    const rows = await req.jobRepo.all(
      `SELECT j.id, j.job_no, j.type, j.status, j.description, j.asset_id, j.workshop_id,
              j.requested_at, j.completed_at, j.closed_at, j.total_cost, j.legacy_ref,
              a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
              w.code AS workshop_code, w.name AS workshop_name, p.name AS project_name
         FROM job_cards j
         LEFT JOIN assets a ON a.id = j.asset_id
         LEFT JOIN workshops w ON w.id = j.workshop_id
         LEFT JOIN projects p ON p.id = j.project_id
        ${where}
        ORDER BY (CASE WHEN j.asset_id = ? THEN 0 ELSE 1 END) ASC,
                 (CASE WHEN COALESCE(j.legacy_ref, '') = 'general-workshop' THEN 1 ELSE 0 END) ASC,
                 ${order}
        LIMIT ?`,
      ...params, assetId, limit
    );
    res.json(rows.map((r) => ({ ...r, same_vehicle: assetId && r.asset_id === assetId ? 1 : 0 })));
  })
);

router.post(
  '/admin/reassign',
  requireAuth,
  asyncHandler((req, res) => {
    const b = req.body || {};
    try {
      const out = adminInterchange.moveItemsToJob(req.user, {
        targetJobId: b.target_job_id !== undefined ? b.target_job_id : b.targetJobId,
        items: b.items || {},
        reason: b.reason || null,
      });
      res.json(out);
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  })
);

router.post(
  '/admin/interchange',
  requireAuth,
  asyncHandler((req, res) => {
    const b = req.body || {};
    try {
      const out = adminInterchange.interchangeBetweenJobs(req.user, {
        jobAId: b.job_a_id !== undefined ? b.job_a_id : b.jobAId,
        jobBId: b.job_b_id !== undefined ? b.job_b_id : b.jobBId,
        moveAToB: b.move_a_to_b !== undefined ? b.move_a_to_b : b.moveAToB,
        moveBToA: b.move_b_to_a !== undefined ? b.move_b_to_a : b.moveBToA,
        reason: b.reason || null,
      });
      res.json(out);
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  })
);

// ---- detail ---------------------------------------------------------------

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const pg = repo.client === 'postgres';
    const shelfQty = pg ? 'GREATEST' : 'MAX';
    const mrnDateRange = pg
      ? `CAST(m.req_date AS DATE) BETWEEN CAST(j.requested_at AS DATE) - 7 AND CAST(COALESCE(j.closed_at, j.completed_at, NOW()) AS DATE) + 7`
      : `date(m.req_date) BETWEEN date(j.requested_at, '-7 days') AND date(COALESCE(j.closed_at, j.completed_at, date('now')), '+7 days')`;
    const id = toInt(req.params.id);
    const job = await loadJobAsync(repo, id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    job.read_only = !pg && scope.isReadOnly(req.user, job.workshop_id);

    const approvals = await repo.all('SELECT * FROM job_approvals WHERE job_id = ? ORDER BY id', id);
    const dailyWork = await repo.all('SELECT * FROM job_daily_work WHERE job_id = ? ORDER BY work_date, id', id);
    const parts = await repo.all('SELECT * FROM job_parts WHERE job_id = ? ORDER BY id', id);
    // MRN request lines behind this job (requested, on order, or received), linked by
    // job_id, job_parts attachment, or unlinked vehicle date window [job start - 7d ... job close + 7d].
    const mrnItems = pg
      ? await repo.all(
        `SELECT m.id AS mrn_id, m.mrn_no, m.req_date, m.approval_status,
                ml.id AS mrn_line_id, ml.description, ml.category, ml.qty, ml.qty_received,
                ml.buying_priority, ml.priority_note, ml.priority_updated_at, ml.priority_updated_by,
                ml.purchase_source, ml.purchased_at,
                g.id AS grn_id, g.grn_no, g.delivery_date, g.unit_price,
                ROUND((COALESCE(gi.qty_issued, 0) - COALESCE(gr.qty_returned, 0))::numeric, 2)::double precision AS qty_issued,
                ROUND(GREATEST(0, COALESCE(g.qty, ml.qty_received, 0) - (COALESCE(gi.qty_issued, 0) - COALESCE(gr.qty_returned, 0)))::numeric, 2)::double precision AS remaining_in_store,
                (tjp.mrn_line_id IS NOT NULL OR tjg.grn_id IS NOT NULL) AS attached_this_job,
                gw.gw_part_id AS general_ws_part_id,
                gw.gw_min_no AS general_ws_min_no
           FROM mrn_lines ml
           JOIN mrn m ON m.id = ml.mrn_id
           JOIN job_cards j ON j.id = ?
           LEFT JOIN grn g ON (g.mrn_line_id = ml.id OR (g.mrn_line_id IS NULL AND g.mrn_id = ml.mrn_id))
           LEFT JOIN (
             SELECT grn_id, SUM(qty) AS qty_issued FROM issues WHERE grn_id IS NOT NULL GROUP BY grn_id
           ) gi ON gi.grn_id = g.id
           LEFT JOIN (
             SELECT ir.grn_id, SUM(r.qty) AS qty_returned
               FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id
              WHERE ir.grn_id IS NOT NULL GROUP BY ir.grn_id
           ) gr ON gr.grn_id = g.id
           LEFT JOIN (
             SELECT DISTINCT mrn_line_id FROM job_parts WHERE job_id = ? AND mrn_line_id IS NOT NULL
           ) tjp ON tjp.mrn_line_id = ml.id
           LEFT JOIN (
             SELECT DISTINCT ix.grn_id
               FROM job_parts jp JOIN issues ix ON jp.source_type = 'issue' AND ix.id = jp.source_id
              WHERE jp.job_id = ? AND ix.grn_id IS NOT NULL
           ) tjg ON tjg.grn_id = g.id
           LEFT JOIN (
             SELECT DISTINCT ON (jp.mrn_line_id) jp.mrn_line_id, jp.id AS gw_part_id, i.min_no AS gw_min_no
               FROM job_parts jp
               JOIN job_cards jc ON jc.id = jp.job_id
               LEFT JOIN issues i ON jp.source_type = 'issue' AND i.id = jp.source_id
              WHERE COALESCE(jc.legacy_ref, '') = 'general-workshop' AND jp.mrn_line_id IS NOT NULL
              ORDER BY jp.mrn_line_id, jp.id
           ) gw ON gw.mrn_line_id = ml.id
          WHERE (m.job_id = j.id
                 AND NOT EXISTS (
                   SELECT 1 FROM job_parts jp JOIN job_cards jc ON jc.id = jp.job_id
                    WHERE jp.mrn_line_id = ml.id AND jp.job_id <> j.id AND COALESCE(jc.legacy_ref, '') <> 'general-workshop'
                 ))
             OR tjp.mrn_line_id IS NOT NULL
             OR (m.job_id IS NULL
                 AND j.asset_id IS NOT NULL
                 AND m.asset_id = j.asset_id
                 AND NOT EXISTS (
                   SELECT 1 FROM job_parts jp JOIN job_cards jc ON jc.id = jp.job_id
                    WHERE jp.mrn_line_id = ml.id AND COALESCE(jc.legacy_ref, '') <> 'general-workshop'
                 )
                 AND ${mrnDateRange})
          ORDER BY m.id DESC, ml.id`,
        id, id, id
      )
      : await repo.all(
        `SELECT m.id AS mrn_id, m.mrn_no, m.req_date, m.approval_status,
                ml.id AS mrn_line_id, ml.description, ml.category, ml.qty, ml.qty_received,
                ml.buying_priority, ml.priority_note, ml.priority_updated_at, ml.priority_updated_by,
                ml.purchase_source, ml.purchased_at,
                g.id AS grn_id, g.grn_no, g.delivery_date, g.unit_price,
                ROUND((COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0) - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id WHERE ir.grn_id = g.id), 0)), 2) AS qty_issued,
                ROUND(${shelfQty}(0, COALESCE(g.qty, ml.qty_received, 0) - (COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0) - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id WHERE ir.grn_id = g.id), 0))), 2) AS remaining_in_store,
                EXISTS (
                  SELECT 1 FROM job_parts jp
                   WHERE jp.job_id = j.id
                     AND (jp.mrn_line_id = ml.id
                          OR (jp.source_type = 'issue' AND g.id IS NOT NULL AND EXISTS (
                            SELECT 1 FROM issues ix WHERE ix.id = jp.source_id AND ix.grn_id = g.id
                          )))
                ) AS attached_this_job,
                (SELECT jp.id FROM job_parts jp
                   JOIN job_cards jc ON jc.id = jp.job_id
                  WHERE COALESCE(jc.legacy_ref, '') = 'general-workshop'
                    AND (jp.mrn_line_id = ml.id
                         OR (jp.source_type = 'issue' AND g.id IS NOT NULL AND EXISTS (
                           SELECT 1 FROM issues ix WHERE ix.id = jp.source_id AND ix.grn_id = g.id
                         )))
                  ORDER BY jp.id LIMIT 1) AS general_ws_part_id,
                (SELECT i.min_no FROM job_parts jp
                   JOIN job_cards jc ON jc.id = jp.job_id
                   JOIN issues i ON jp.source_type = 'issue' AND i.id = jp.source_id
                  WHERE COALESCE(jc.legacy_ref, '') = 'general-workshop'
                    AND (jp.mrn_line_id = ml.id OR (g.id IS NOT NULL AND i.grn_id = g.id))
                  ORDER BY jp.id LIMIT 1) AS general_ws_min_no
           FROM mrn_lines ml
           JOIN mrn m ON m.id = ml.mrn_id
           LEFT JOIN grn g ON (g.mrn_line_id = ml.id OR (g.mrn_line_id IS NULL AND g.mrn_id = ml.mrn_id))
           JOIN job_cards j ON j.id = ?
          WHERE (m.job_id = j.id
                 AND NOT EXISTS (
                   SELECT 1 FROM job_parts jp
                     JOIN job_cards jc ON jc.id = jp.job_id
                    WHERE jp.mrn_line_id = ml.id
                      AND jp.job_id <> j.id
                      AND COALESCE(jc.legacy_ref, '') <> 'general-workshop'
                 ))
             OR ml.id IN (SELECT mrn_line_id FROM job_parts WHERE job_id = j.id AND mrn_line_id IS NOT NULL)
             OR (m.job_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM job_parts jp
                     JOIN job_cards jc ON jc.id = jp.job_id
                    WHERE jp.mrn_line_id = ml.id
                      AND COALESCE(jc.legacy_ref, '') <> 'general-workshop'
                 )
                 AND m.asset_id = j.asset_id
                 AND ${mrnDateRange})
          ORDER BY m.id DESC, ml.id`,
        id
      );
    const labour = await repo.all('SELECT * FROM job_labour WHERE job_id = ? ORDER BY id', id);
    const oilIssues = await repo.all(
      `SELECT sl.*, pr.name AS product_name, pr.unit FROM stock_ledger sl
         JOIN products pr ON pr.id = sl.product_id
        WHERE sl.job_id = ? AND sl.kind = 'issue' ORDER BY sl.id`,
      id
    );
    const generalIssues = await repo.all(
      `SELECT g.*, si.name AS item_name FROM general_item_txns g
         JOIN store_items si ON si.id = g.store_item_id
        WHERE g.job_id = ? AND g.txn_type = 'issue' ORDER BY g.id`,
      id
    );
    const cost = await costing.reconciledCostAsync(repo, id);
    const readiness = await costing.closureReadinessAsync(repo, id);
    const snapshot = await repo.get('SELECT * FROM job_costs WHERE job_id = ? ORDER BY id DESC LIMIT 1', id);
    const unissued_shelf_parts = mrnItems.filter((m) => m.grn_id && m.remaining_in_store > 0.001);

    let hydraulicWork = null;
    try {
      const config = require('../config');
      if (!pg && config.hydraulicEnabled) {
        const hydBridge = require('../hydraulic/assetBridge');
        hydraulicWork = hydBridge.getHydraulicWorkForJobCard(id, {
          assetId: job.asset_id,
          refDateFrom: job.started_at || job.requested_at || job.created_at,
          refDateTo: job.closed_at || job.completed_at || new Date().toISOString().slice(0, 10),
        });
      }
    } catch (_) {}

    res.json({
      job,
      // Stage 6: the field side — site, times, response and downtime, km and their cost.
      field: require('../lib/field').viewFromDailyWork(job, dailyWork),
      // Stage 7: the workshops this card was sent between, and why.
      handovers: await repo.all(`SELECT h.id, h.job_id, h.reason, h.moved_at, h.from_workshop_id, h.to_workshop_id,
        fw.name AS from_name, tw.name AS to_name, COALESCE(u.full_name, u.username) AS moved_by,
        j.job_no, j.workshop_id, a.code AS asset_code FROM job_workshop_moves h LEFT JOIN workshops fw ON fw.id = h.from_workshop_id
        LEFT JOIN workshops tw ON tw.id = h.to_workshop_id LEFT JOIN users u ON u.id = h.moved_by
        JOIN job_cards j ON j.id = h.job_id LEFT JOIN assets a ON a.id = j.asset_id WHERE h.job_id = ? ORDER BY h.moved_at, h.id`, id),
      // Job cards plan, Part 2: attended or not, and why not (the reasons given, newest first).
      attended: pg ? null : require('../lib/jobs_flow').attendanceOf(req.user, id),
      approvals,
      dailyWork,
      parts,
      mrnItems,
      unissued_shelf_parts,
      outsourcingRequests: await repo.all(`SELECT r.*, v.name AS vendor_name, u.full_name AS assigned_engineer_name, cr.full_name AS created_by_name, cl.invoice_no AS posted_invoice_no, cl.amount AS posted_invoice_amount FROM outsourcing_requests r LEFT JOIN outsourcing_vendors v ON v.id = r.vendor_id LEFT JOIN users u ON u.id = r.assigned_engineer_id LEFT JOIN users cr ON cr.id = r.created_by LEFT JOIN outsourcing_cost_links cl ON cl.request_id = r.id WHERE r.repair_job_id = ? ORDER BY r.id DESC`, id),
      hydraulicWork,
      labour: cost.labourLines,
      labourStored: labour,
      oilIssues,
      generalIssues,
      cost,
      readiness,
      snapshot,
      nextStates: jobstate.nextStates(job.status),
      canReopen: jobstate.canReopen(req.user),
      // Partial close (W2): whether it is switched on, this card's reopen requests, and the cards
      // either side of a partial close — the one this continues, and the one continuing it.
      partialCloseEnabled: await jobstate.partialCloseEnabledAsync(repo),
      reopenRequests: await closeLib.requestsForAsync(repo, id),
      continues: job.continues_job_id ? await repo.get('SELECT id, job_no, status FROM job_cards WHERE id = ?', job.continues_job_id) : null,
      continuedAs: await repo.all('SELECT id, job_no, status FROM job_cards WHERE continues_job_id = ? ORDER BY id', id),
      workRecorded: await closeLib.workRecordedAsync(repo, job),
      // Approval limit for closing it fully: does this person's limit cover the job's cost?
      closeLimit: job.status !== 'CLOSED' && hasCap(req.user, 'jobs.close', 'jobs.close_on_date')
        ? await approvalLimits.checkAsync(repo, req.user, 'job_close', cost.total_cost) : null,
      reopens: await repo.all(
        `SELECT r.*, u.username AS reopened_by_name FROM job_reopens r
           LEFT JOIN users u ON u.id = r.reopened_by
          WHERE r.job_id = ? ORDER BY r.id DESC`, id),
      inspections: await jobInspections.getJobInspectionDataAsync(repo, id, {
        job,
        readOnly: job.read_only || (!isAdmin(req.user) && !hasCap(req.user, ...INSPECTION_WRITE_CAPS)),
      }),
    });
  })
);

// ---- state transitions ----------------------------------------------------

function accessDb(repo) {
  const sqlFor = (sql) => sql.replace(/\bcore\.(\w+)/g, (_match, name) => repo.table(name));
  return { client: repo.client, all: (sql, params = []) => repo.all(sqlFor(sql), ...params),
    get: (sql, params = []) => repo.get(sqlFor(sql), ...params) };
}

async function actingSigner(repo, user, capability, requested) {
  if (repo.client === 'sqlite') return standIn.resolveActingFor(user, capability, requested);
  const db = accessDb(repo);
  const delegations = await activeDelegations(user.id, true, db);
  if (!delegations.length && !requested) return null;
  const authRepo = require('../db/repos/authRepo');
  if (!requested && (await authRepo.getUserAccess({ ...user, skipDelegations: true })).caps.includes(capability)) return null;
  for (const { granter_id } of delegations) {
    if (requested && Number(granter_id) !== Number(requested)) continue;
    const granter = await repo.get('SELECT id, username, full_name FROM users WHERE id = ?', granter_id);
    if (granter && (requested || (await authRepo.getUserAccess({ ...granter, roles: await authRepo.rolesForUser(granter.id), skipDelegations: true }, { includeContext: false })).caps.includes(capability))) return granter;
  }
  if (requested) throw Object.assign(new Error('You do not have an active delegation from this person.'), { status: 403 });
  return null;
}

function signerName(actor, granter) {
  const name = actor?.full_name || actor?.username || 'user';
  return granter ? `${name} for ${granter.full_name || granter.username || 'manager'}` : name;
}

async function changeState(repo, req, id, target, reason, action = 'transition') {
  const reply = (status, body) => ({ status, body });
  const finish = async () => {
    await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: id, action, before: { status: job.status }, after: { status: target }, reason });
    return { status: 200, previousStatus: job.status, body: { ...await loadJobAsync(repo, id), nextStates: jobstate.nextStates(target) } };
  };
  const job = await repo.get(`SELECT * FROM job_cards WHERE id = ?${repo.forUpdate}`, id);
  if (!job) return reply(404, { error: 'Job not found' });


  if (target === jobstate.PARTIAL) {
    return reply(400, { error: 'Use "Partly close" — it asks for a note and can open the vehicle\'s new job.' });
  }
  const check = jobstate.checkTransition(job.status, target, req.user);
  if (!check.ok) return reply(400, { error: check.error });

  if (jobstate.isReopen(job.status, target)) {
    if (job.status === 'CLOSED' && !isAdmin(req.user)) return reply(403, { error: 'Only an administrator may reopen a closed job' });
    // With partial close switched on, a reopen is ASKED FOR and approved by somebody else.
    if (await jobstate.partialCloseEnabledAsync(repo)) {
      return reply(409, { error: 'Reopening now goes through a request: press "Request reopen", and another manager approves it.', use_request: true });
    }
    // Reopening a closed card is still "opening a job" for that vehicle.
    const blocked = await closeLib.reopenBlockerAsync(repo, job);
    if (blocked) return reply(blocked.status, { error: blocked.error, blocking_job: blocked.blocking_job });
    // A reopen rewrites cost history, so it must say why. Every other transition is
    // self-explanatory from the state pair; this one is not.
    if (!String(reason || '').trim()) {
      return reply(400, { error: 'A reason is required to reopen a closed job' });
    }
    await closeLib.applyReopenAsync(repo, job, { userId: req.user.id, reason });
    return finish();
  }

  // Closure gate. A card that was already closed once cleared this gate (or was closed by
  // import / close-on-date, which never enforced it) — re-blocking it would strand every
  // reopened legacy job in IN_PROGRESS forever, so the gate applies to first closures only.
  // With partial close switched on nothing is stranded (an unfinished card can be partly
  // closed), so the gate applies to every live card; only reopened imported history is excused.
  if (target === 'CLOSED') {
    const fail = await closeLib.closeGateAsync(repo, job);
    if (fail) return reply(409, fail);
    // Approval limit: a job that costs more than this person may sign off is closed by someone
    // with a higher limit.
    const within = await approvalLimits.checkAsync(repo, req.user, 'job_close', await approvalLimits.jobValueAsync(repo, id));
    if (!within.ok) return reply(403, approvalLimits.refusal(within, 'This job costs'));
  }

  let actingFor = null;
  let signedName = null;
  const actorUser = await repo.get('SELECT full_name, username FROM users WHERE id = ?', req.user.id);

  if (check.def.action === 'transport_approve') {
    actingFor = await actingSigner(repo, req.user, 'jobs.approve_transport', req.body.stand_in_for);
    signedName = signerName(actorUser, actingFor);
  } else if (check.def.action === 'ops_approve') {
    actingFor = await actingSigner(repo, req.user, 'jobs.approve_operations', req.body.stand_in_for);
    signedName = signerName(actorUser, actingFor);
    const transRow = await repo.get(`SELECT approver_id FROM job_approvals WHERE job_id = ? AND role = 'transport_manager' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, id);
    if (transRow && (transRow.approver_id === req.user.id || (actingFor && transRow.approver_id === actingFor.id)) && !isAdmin(req.user)) {
      return reply(403, { error: 'Segregation of duties violation: Operational approval cannot be given by the same person who gave Transport approval.' });
    }
  } else if (check.def.action === 'reject' || check.def.action === 'return') {
    const cap = hasCap(req.user, 'jobs.approve_operations') ? 'jobs.approve_operations' : 'jobs.approve_transport';
    actingFor = await actingSigner(repo, req.user, cap, req.body.stand_in_for);
    signedName = signerName(actorUser, actingFor);
  }

  const now = repo.now();
  const sets = ['status = ?', 'updated_at = ' + now];
  const params = [target];

  switch (check.def.action) {
    case 'transport_approve':
      sets.push('approved_transport_at = ' + now);
      await repo.run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, 'transport_manager', ?, ?, 'approved', ?)`, id, req.user.id, signedName, reason);
      break;
    case 'ops_approve':
      sets.push('approved_ops_at = ' + now);
      await repo.run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, 'operational_manager', ?, ?, 'approved', ?)`, id, req.user.id, signedName, reason);
      break;
    case 'reject':
    case 'return': {
      const role = hasCap(req.user, 'jobs.approve_operations') ? 'operational_manager' : 'transport_manager';
      await repo.run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, ?, ?, ?, 'rejected', ?)`, id, role, req.user.id, signedName, reason);
      break;
    }
    case 'assign':
      break;
    case 'start_or_reopen':
      // (A reopen is handled above, by closeLib.applyReopen.)
      if (!job.started_at) sets.push('started_at = ' + now);
      await repo.run(`UPDATE assets SET status='under_repair' WHERE id = ? AND status <> 'decommissioned'`, job.asset_id);
      break;
    case 'mark_complete':
      // A card that was reopened goes back to the month it was first closed in, so a cost
      // report already issued for that month does not change behind the owner's back.
      if (job.original_completed_at) { sets.push('completed_at = ?'); params.push(job.original_completed_at); }
      else sets.push('completed_at = ' + now);
      break;
    case 'close':
      sets.push('closed_at = ' + now);
      await repo.run(`UPDATE job_reopens SET reclosed_at = ${now} WHERE job_id = ? AND reclosed_at IS NULL`, id);
      break;
    default:
      break;
  }

  const updated = await repo.run(`UPDATE job_cards SET ${sets.join(', ')} WHERE id = ? AND status = ?`, ...params, id, job.status);
  if (updated.changes !== 1) {
    const err = new Error('Job is already closed or its state changed; reload and try again.');
    err.status = 409;
    throw err;
  }

  if (target === 'CLOSED') {
    await costing.snapshotJobCostAsync(repo, id);
    await repo.run(`UPDATE assets SET status='active' WHERE id = ? AND status='under_repair'`, job.asset_id);
  }
  return finish();
}

router.post(
  '/:id/transition',
  requireAuth,
  transitionValidation,
  mustOwn,
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    const { to, reason = null } = req.body;
    const result = await req.jobRepo.mutation(req, 'transition', (repo) => changeState(repo, req, id, to, reason));
    if (result.status === 200 && !result.replayed) notifyJob(id, 'transition', to);
    return sendMutation(res, result);
  })
);

router.post('/bulk-transition', requireAuth, asyncHandler(async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map((id) => toInt(id)).filter(Boolean) : [];
  const target = req.body.to;
  const reason = req.body.reason ? String(req.body.reason).trim() : null;
  if (!ids.length) return res.status(400).json({ error: 'ids array required' });
  if (!jobstate.isValidState(target)) return res.status(400).json({ error: `Invalid target state: ${target}` });
  const result = await req.jobRepo.mutation(req, 'bulk-transition', async (repo) => {
    const succeeded = [];
    const failed = [];
    for (const id of ids) {
      const job = await repo.get('SELECT job_no, type FROM job_cards WHERE id = ?', id);
      const refusal = repo.client === 'sqlite' ? scope.jobRefusal(req.user, id)
        : job?.type === 'fabrication' && !hasCap(req.user, 'fabrication.view', 'fabrication.issue_target') && !isAdmin(req.user)
          ? { error: 'Job not found' } : null;
      const result = refusal ? { status: 403, body: refusal } : await changeState(repo, req, id, target, reason, 'bulk_transition');
      if (result.status === 200) succeeded.push({ id, job_no: job.job_no, prev_status: result.previousStatus, new_status: target });
      else failed.push({ id, job_no: job?.job_no, ...result.body });
    }
    return { status: 200, body: { ok: true, succeeded, failed, total: ids.length, success_count: succeeded.length, fail_count: failed.length } };
  });
  if (!result.replayed) for (const item of result.body.succeeded || []) notifyJob(item.id, 'transition', target);
  return sendMutation(res, result);
}));

// Close a job card ON A CHOSEN (usually past) date — the correction tool for old cards that were
// finished in the yard but never closed in the system. Bypasses the step-by-step state machine
// (an old REQUESTED card can never legally reach CLOSED) but NOT the audit trail: the close is
// recorded with who/when/backdate. The date drives the monthly cost report (completed_at month).
// Unpriced lines don't block — they're returned as a warning so the office can price them later.
router.post(
  '/:id/close-on-date',
  requireAuth,
  requireCap('jobs.close_on_date'),
  mustOwn,
  jobAction('close_on_date', async (req, repo) => {
    const id = toInt(req.params.id);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    if (job.status === 'CLOSED') return jobError(409, 'Job is already closed (' + String(job.completed_at || '').slice(0, 10) + ')');
    if (job.status === jobstate.PARTIAL) return jobError(409, 'This job is partly closed — use "Close fully" once everything is priced.');

    const date = String(req.body.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
      return jobError(400, 'A valid close date (YYYY-MM-DD) is required');
    }
    if (date > new Date().toISOString().slice(0, 10)) {
      return jobError(400, 'Close date cannot be in the future');
    }
    const reason = req.body.reason || null;

    const readiness = await costing.closureReadinessAsync(repo, id);
    // W-D12: with partial close switched on, a live card that is not ready becomes PARTLY closed
    // on that date — a backdated FULL close needs the full check like any other. Imported history
    // closes as before.
    if (await jobstate.partialCloseEnabledAsync(repo) && !job.is_historical && !readiness.ready) {
      const out = await closeLib.partialCloseAsync(repo, job, { user: req.user, note: reason, date,
        fromStatuses: jobstate.STATES.filter((st) => !jobstate.isFinal(st) && st !== jobstate.PARTIAL) });
      await repo.audit({
        userId: req.user.id, entity: 'job_card', entityId: id, action: 'partial_close_on_date',
        before: { status: job.status, completed_at: job.completed_at },
        after: { status: jobstate.PARTIAL, completed_at: date, partial_closed_at: date }, reason,
      });
      const n = out.missing.length;
      return jobResult({
        ...await loadJobAsync(repo, id), nextStates: jobstate.nextStates(jobstate.PARTIAL), partly_closed: true,
        warning: `Partly closed on ${date} — ${n} thing${n === 1 ? '' : 's'} still missing. Close it fully once they are done.`,
        missing: out.missing,
      });
    }
    // A full close, so the approval limit applies as for any other.
    const within = await approvalLimits.checkAsync(repo, req.user, 'job_close', await approvalLimits.jobValueAsync(repo, id));
    if (!within.ok) return jobResult(approvalLimits.refusal(within, 'This job costs'), 403);
    // The chosen date replaces the original-month anchor, including on subsequent closes.
    await repo.run(`UPDATE job_cards SET status = 'CLOSED', completed_at = ?, closed_at = ?,
              original_completed_at = NULL, updated_at = ${repo.now()} WHERE id = ?`, date, date, id);
    await repo.run(`UPDATE job_reopens SET reclosed_at = ${repo.now()} WHERE job_id = ? AND reclosed_at IS NULL`, id);
    await costing.snapshotJobCostAsync(repo, id);
    await closeLib.releaseVehicleAsync(repo, job);

    await repo.audit({
      userId: req.user.id, entity: 'job_card', entityId: id, action: 'close_on_date',
      before: { status: job.status, completed_at: job.completed_at },
      after: { status: 'CLOSED', completed_at: date }, reason,
    });
    return jobResult({
      ...await loadJobAsync(repo, id),
      nextStates: jobstate.nextStates('CLOSED'),
      warning: readiness.ready ? null : `Closed with ${readiness.missing.length} unpriced line(s) — price them and totals will refresh.`,
      missing: readiness.ready ? [] : readiness.missing,
    });
  }, (req, body) => publishClose(req, body, body.partly_closed ? 'partial_close' : 'close_on_date'))
);

// ---- partial close and reopen requests (src/lib/job_close.js) --------------

// Partly close: the work is done and the vehicle has left, but prices or records are missing.
// Optionally opens the vehicle's new card at the same time, pointing back to this one.
router.post(
  '/:id/partial-close',
  requireAuth,
  requireCap('jobs.partial_close'),
  mustOwn,
  jobAction('partial_close', async (req, repo) => {
    if (!await jobstate.partialCloseEnabledAsync(repo)) return jobError(409, 'Partial close is switched off');
    const id = toInt(req.params.id);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    const b = req.body || {};
    let out;
    try {
      out = await closeLib.partialCloseAsync(repo, job, { user: req.user, note: b.note, openNew: !!b.open_new,
        newJob: { description: b.new_description, type: b.new_type } });
    } catch (e) {
      if (e.status && e.extra && e.extra.blocking_job) return jobResult({ error: e.message, blocking_job: e.extra.blocking_job }, e.status);
      throw e;
    }
    await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'partial_close',
      before: { status: job.status, completed_at: job.completed_at },
      after: { status: jobstate.PARTIAL, completed_at: out.job.completed_at, missing: out.missing.length, new_job_id: out.newJobId },
      reason: out.job.partial_note || null });
    let newJob = null;
    if (out.newJobId) {
      newJob = await loadJobAsync(repo, out.newJobId);
      await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: out.newJobId, action: 'create',
        after: { job_no: newJob.job_no, continues_job_id: id } });
    }
    return jobResult({ ...await loadJobAsync(repo, id), nextStates: jobstate.nextStates(jobstate.PARTIAL), missing: out.missing, new_job: newJob });
  }, (req, body) => publishClose(req, body, 'partial_close'))
);

// Ask for a partly closed or closed card to be reopened. Someone else holding jobs.reopen decides.
router.post(
  '/:id/reopen-request',
  requireAuth,
  requireCap('jobs.reopen_request'),
  mustOwn,
  jobAction('reopen_request', async (req, repo) => {
    if (!await jobstate.partialCloseEnabledAsync(repo)) return jobError(409, 'Reopen requests are switched off — a manager reopens the job directly.');
    const id = toInt(req.params.id);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    const r = await closeLib.requestReopenAsync(repo, job, { userId: req.user.id, reason: (req.body || {}).reason });
    await repo.audit({ userId: req.user.id, entity: 'job_reopen_request', entityId: r.id, action: 'create',
      after: { job_id: id, job_no: job.job_no, job_status: job.status }, reason: r.reason });
    return jobResult(r, 201);
  }, () => emitter.emit('dashboard_refresh', { reason: 'reopen_request' }))
);

// ---- daily work -----------------------------------------------------------

async function checkJobDaysOpen(repo, dates, workshopId) {
  const flag = await repo.get("SELECT value FROM settings WHERE key = 'attendance_enabled'");
  if (flag?.value !== '1') return { ok: true };
  const ws = workshopId && (repo.client === 'postgres' || scope.enabled()) ? Number(workshopId) : null;
  for (const day of new Set(dates.filter(Boolean).map((d) => String(d).slice(0, 10)))) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) continue;
    const lock = await repo.get(`SELECT 1 FROM workday_signoffs WHERE work_date = ?
      AND signed_at IS NOT NULL AND unlocked_at IS NULL ${ws ? 'AND workshop_id IN (0, ?)' : ''} LIMIT 1`, day, ...(ws ? [ws] : []));
    if (lock) return { ok: false, status: 423, body: {
      error: `${day} is signed off, so its attendance and daily work are locked. Ask a manager to unlock the day.`, locked_date: day,
    } };
  }
  return { ok: true };
}

const isGeneralJob = (job) => /^general-workshop(:|$)/.test(job.legacy_ref || '');

async function jobHomeWorkshop(repo, user) {
  if (user?.activeWorkshopId && !user.isAllSitesMode) return Number(user.activeWorkshopId);
  const home = user?.id && await repo.get('SELECT w.id FROM users u JOIN workshops w ON w.id = u.workshop_id WHERE u.id = ? AND w.active = TRUE', user.id);
  return home?.id ?? (await repo.get('SELECT id FROM workshops WHERE is_default = TRUE ORDER BY id LIMIT 1'))?.id ?? null;
}

async function generalJobId(repo, workshopId, { create = false } = {}) {
  const w = workshopId ? await repo.get('SELECT id, code, is_default FROM workshops WHERE id = ?', workshopId) : null;
  const site = w && !w.is_default ? w : null;
  const ref = site ? `general-workshop:${site.id}` : 'general-workshop';
  const existing = await repo.get('SELECT id FROM job_cards WHERE legacy_ref = ? ORDER BY id LIMIT 1', ref);
  if (existing || !create) return existing?.id ?? 0;
  const jobNo = site ? `GENERAL-WS-${site.code}` : 'GENERAL-WS';
  await repo.run(`INSERT INTO job_cards (job_no, type, description, status, requested_by, requested_at, synthesized_no, legacy_ref, workshop_id)
    VALUES (?, 'repair', 'General workshop (not vehicle-specific)', 'REQUESTED', 'system', CURRENT_DATE, 1, ?, ?)
    ON CONFLICT (job_no) DO NOTHING`, jobNo, ref, site?.id ?? null);
  const job = await repo.get('SELECT id FROM job_cards WHERE job_no = ? AND legacy_ref = ?', jobNo, ref);
  if (!job) throw new Error(`Unable to create workshop catch-all ${jobNo}`);
  return job.id;
}

function workshopReceiptFilter(repo, user, params) {
  const allowed = actionWorkshopReach(repo, user);
  if (allowed == null) return '';
  if (!allowed.length) return ' AND 1 = 0';
  params.push(...allowed);
  return ` AND COALESCE(m.workshop_id, g.store_id) IN (${allowed.map(() => '?').join(',')})`;
}

async function syncAttachedPart(repo, part, targetJob, oldJobId, buckets) {
  const issue = part.source_type === 'issue' && part.source_id
    ? await repo.get(`SELECT * FROM issues WHERE id = ?${repo.forUpdate}`, part.source_id) : null;
  const assetId = targetJob.asset_id || null;
  if (issue && (issue.job_id === oldJobId || issue.job_id == null)) {
    const ym = String(issue.issue_date || '').slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(ym)) {
      const [year, month] = ym.split('-').map(Number);
      for (const id of [issue.asset_id, assetId]) {
        if (id) buckets.set(`${id}:${ym}`, { assetId: id, year, month });
      }
    }
    await repo.run('UPDATE issues SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?', targetJob.id, assetId, issue.id);
    await repo.run("UPDATE stock_moves SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE source_table = 'issues' AND source_id = ?", targetJob.id, assetId, issue.id);
    await repo.run('UPDATE general_item_txns SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE source_issue_id = ?', targetJob.id, assetId, issue.id);
    await repo.run('UPDATE stock_ledger SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE source_issue_id = ?', targetJob.id, assetId, issue.id);
    if (issue.min_id) await repo.run(`UPDATE min_notes SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM issues WHERE min_id = ? AND COALESCE(job_id, 0) <> ?)`, targetJob.id, assetId, issue.min_id, issue.min_id, targetJob.id);
  }
  const lineId = part.mrn_line_id || issue?.mrn_line_id;
  if (lineId) {
    const ml = await repo.get('SELECT mrn_id FROM mrn_lines WHERE id = ?', lineId);
    if (ml) await repo.run(`UPDATE mrn SET job_id = ?, asset_id = COALESCE(?, asset_id) WHERE id = ? AND (job_id IS NULL OR job_id = ?)
      AND NOT EXISTS (SELECT 1 FROM mrn_lines ml JOIN job_parts jp ON jp.mrn_line_id = ml.id WHERE ml.mrn_id = ? AND jp.job_id = ?)`,
    targetJob.id, assetId, ml.mrn_id, oldJobId, ml.mrn_id, oldJobId);
  }
}

router.post(
  '/:id/daily-work',
  requireAuth,
  requireCap('jobs.dailywork'),
  mustOwn,
  jobAction('daily_work_create', async (req, repo) => {
    const id = toInt(req.params.id);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    const b = req.body;
    const workDate = b.work_date || new Date().toISOString().slice(0, 10);
    // The date matters on a partly closed card: work up to the partial-close day only.
    { const g = await jobstate.checkAddAsync(repo, job, 'daily_work', { user: req.user, dates: [workDate] }); if (!g.ok) return jobResult(g.body, g.status); }
    const isExternal = b.is_external ? 1 : 0;
    // A signed-off day is locked (attendance, src/lib/attendance.js).
    { const g = await checkJobDaysOpen(repo, [workDate], job.workshop_id); if (!g.ok) return jobResult(g.body, g.status); }
    const hours = toNum(b.hours, 0);

    // A single entry may list several mechanics ("Buddhika, Krishna"). Split into
    // one row per mechanic (each costs its own hours × rate). "/" is NOT a
    // separator — "Seethananda/seetha" is one person, handled by the resolver.
    let names = [];
    if (Array.isArray(b.mechanics)) names = b.mechanics.filter(Boolean);
    else if (b.mechanic) names = mechanics.splitMechanics(b.mechanic);

    const insertRows = [];
    if (isExternal || names.length === 0) {
      // external repair (no mechanic) or a labour line with no named mechanic
      insertRows.push(isExternal ? null : (b.mechanic || null));
    } else {
      for (const n of names) {
        const r = await mechanics.resolveMechanicAsync(repo, n, { source: 'job_card' });
        insertRows.push(r.resolved ? r.name : n); // store canonical; queue unknowns
      }
    }

    // Owner's rule: each mechanic is charged the FULL hours at their own rate, so
    // every per-mechanic row keeps the full Time(Hrs) -> labour = H × Σ(crew rates).
    // (Matches the import model and dailywork.js; do NOT divide by crew size.)
    const perRowHours = isExternal ? 0 : hours;

    // The machine, recorded on the line itself. Defaults to the card's vehicle, which is right
    // almost always; the exception that makes it worth asking for is the GENERAL-WS card, which
    // has no vehicle of its own and is where every unassigned line is written.
    const lineAsset = toInt(b.asset_id) || job.asset_id || null;

    const created = [];
    const externalFlag = repo.client === 'postgres' ? !!isExternal : isExternal;
    for (const mech of insertRows) {
      const info = await repo.run(
        `INSERT INTO job_daily_work (job_id, work_date, mechanic, description, hours, is_external, external_value, asset_id, travel)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, workDate, mech, b.description || null, perRowHours, externalFlag, isExternal ? toNum(b.external_value, 0) : 0, lineAsset,
        b.travel && !isExternal ? 1 : 0   // Stage 6: travel to a field job — costed like any hour, shown apart
      );
      created.push(info.lastInsertRowid);
    }
    await costing.refreshJobTotalsAsync(repo, id);
    await repo.audit({ userId: req.user.id, entity: 'job_daily_work', entityId: created[0], action: 'create', after: { rows: created.length } });
    const rows = [];
    for (const cid of created) rows.push(await repo.get('SELECT * FROM job_daily_work WHERE id = ?', cid));
    return jobResult(rows, 201);
  })
);

/**
 * Taking a row OFF a job card, which is the exact inverse of attaching one.
 *
 * It used to DELETE. That threw the work away: a mechanic's four hours, or a receipt someone had
 * matched to a line, gone with no way back and nothing in the unassigned pool to re-claim. In
 * practice "remove" almost never means "this never happened" — it means "this is not THIS job's",
 * which is precisely what the catch-all is for. So the row moves there and can be claimed again by
 * the right card, using the picker that already exists.
 *
 * A genuine mistake can still be deleted outright — do it on the GENERAL-WS card itself, which is
 * the one place where "remove" really is the end of the line (see the guard in each handler).
 */
async function settleAfterDetach(repo, job, catchAllId) {
  // The months are read BEFORE the row moves, deliberately. vehicleMonthsForJob derives them from
  // the job's remaining rows, so a month whose only entry was the one being removed would no longer
  // be listed — and its bucket would keep the cost for ever, with nothing pointing at it.
  const months = await costing.vehicleMonthsForJobAsync(repo, job.id, job.asset_id);
  return async () => {
    await costing.refreshJobTotalsAsync(repo, job.id);
    if (catchAllId) await costing.refreshJobTotalsAsync(repo, catchAllId);
    for (const b of months) await costing.recalcVehicleMonthAsync(repo, b.assetId, b.year, b.month);
  };
}

router.delete(
  '/:id/daily-work/:lineId',
  requireAuth,
  requireCap('jobs.dailywork'),
  mustOwn,
  jobAction('daily_work_detach', async (req, repo) => {
    const id = toInt(req.params.id);
    const lineId = toInt(req.params.lineId);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    const row = await repo.get('SELECT * FROM job_daily_work WHERE id = ? AND job_id = ?', lineId, id);
    { const g = await jobstate.checkAddAsync(repo, job, 'daily_work', { user: req.user, dates: row ? [row.work_date] : [] }); if (!g.ok) return jobResult(g.body, g.status); }
    if (!row) return jobError(404, 'Entry not found on this job');
    { const g = await checkJobDaysOpen(repo, [row.work_date], job.workshop_id); if (!g.ok) return jobResult(g.body, g.status); }

    // ensure, not read: on a database that has never had a general entry the card does not exist,
    // and a 0 here would turn "send it back" into "destroy it".
    const gid = isGeneralJob(job) ? id : await generalJobId(repo, job.workshop_id, { create: true });
    // On the catch-all there is nowhere further to send it, so removing means removing.
    const unlink = gid !== id;
    const settle = await settleAfterDetach(repo, job, unlink ? gid : null);

    if (unlink) await repo.run('UPDATE job_daily_work SET job_id = ? WHERE id = ?', gid, lineId);
    else await repo.run('DELETE FROM job_daily_work WHERE id = ?', lineId);
    await settle();

    await repo.audit({ userId: req.user.id, entity: 'job_daily_work', entityId: lineId,
      action: unlink ? 'unlink' : 'delete', before: { job_id: id }, after: unlink ? { job_id: gid } : null });
    return jobResult({ ok: true, unlinked: !!unlink,
      message: unlink ? 'Moved to unassigned daily work' : 'Entry deleted' });
  })
);

// ---- work and goods nobody has put on a job yet ----------------------------
//
// Two things get recorded before anyone knows which job card they belong to:
//   * labour booked to the GENERAL-WS catch-all — 159 rows, most of them naming their
//     machine in the description ("AC-06 — Compressor clean and repair")
//   * goods received against a request that was never tied to a job — 914 receipts, and
//     870 of those DO name a vehicle on the request, so the right job is usually obvious
// Both used to be findable only by hunting. Now the job card's own Add buttons offer them,
// which is the moment someone actually knows where they belong.

// The pool is the workshop's general card (src/lib/workshops.js): one per workshop, so with the
// workshops kept apart (Stage 3) each sees and claims only its own. The pool a list is read from
// is the job card's workshop when one is given (the job card's own Add buttons), else your own.
async function poolWorkshop(repo, req) {
  const jobId = toInt(req.query.job_id);
  const j = jobId ? await repo.get('SELECT workshop_id FROM job_cards WHERE id = ?', jobId) : null;
  if (j && !(await actionJobRefusal(repo, req.user, jobId))) return j.workshop_id;
  return jobHomeWorkshop(repo, req.user);
}

/**
 * Work nobody has put on a job yet, searchable BY VEHICLE.
 *
 * The vehicle is now a column on the line (job_daily_work.asset_id), recorded when the work is
 * written down. It used to be inferred from the description, and that was measured and thrown away:
 * over the 2,535 rows whose job card already names a vehicle the guess fired 86 times and was RIGHT
 * 7, because 223 registry rows are cost centres whose code carries no digit — so "Service bay door
 * fixing" became the asset "Service", and "AC-06 — Compressor clean and repair", the row the whole
 * feature was built around, resolved to nothing at all.
 *
 * The 159 rows already in the pool have no vehicle recorded, and are shown as unknown rather than
 * filled in with a guess. PATCH /api/daily-work/:id { asset_id } is how one gets named, by somebody
 * who actually recognises the work.
 *
 * The search still matches the description, because that is where the machine was written for ten
 * years, and it normalises punctuation both ways: AC06, ac-06, AC 06 and AC-06 all find each other.
 */
router.get('/unassigned/daily-work', requireAuth, asyncHandler(async (req, res) => {
  const repo = req.jobRepo;
  const gid = await generalJobId(repo, await poolWorkshop(repo, req));
  if (!gid) return res.json([]);
  const assetId = toInt(req.query.asset_id);
  const clauses = ['d.job_id = ?']; const params = [gid];

  if (req.query.q && String(req.query.q).trim()) {
    const raw = String(req.query.q).trim();
    const esc = (t) => t.replace(/[\\%_]/g, (c) => '\\' + c);
    const like = '%' + esc(raw) + '%';
    const ors = [
      `d.description LIKE ? ESCAPE '\\'`,
      `d.mechanic LIKE ? ESCAPE '\\'`,
      `a.code LIKE ? ESCAPE '\\'`,
      `a.registration LIKE ? ESCAPE '\\'`,
    ];
    params.push(like, like, like, like);
    const norm = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (norm.length >= 2) {
      const normLike = '%' + esc(norm) + '%';
      // Punctuation stripped from BOTH sides, so it does not matter how either was typed.
      ors.push(`REPLACE(REPLACE(REPLACE(UPPER(d.description), '-', ''), ' ', ''), '/', '') LIKE ? ESCAPE '\\'`);
      ors.push(`a.code_norm LIKE ? ESCAPE '\\'`);
      params.push(normLike, normLike);
    }
    clauses.push('(' + ors.join(' OR ') + ')');
  }
  const pg = repo.client === 'postgres';
  const dateExpr = (col) => (pg ? `CAST(${col} AS DATE)` : `date(${col})`);
  if (req.query.from) { clauses.push(`${dateExpr('d.work_date')} >= ${pg ? 'CAST(? AS DATE)' : 'date(?)'}`); params.push(String(req.query.from)); }
  if (req.query.to) { clauses.push(`${dateExpr('d.work_date')} <= ${pg ? 'CAST(? AS DATE)' : 'date(?)'}`); params.push(String(req.query.to)); }

  // This job's own machine first, then newest — the same ordering the parts picker uses, and for
  // the same reason: the line you are looking for is nearly always about the vehicle in front of
  // you. Ordered in SQL so the LIMIT cannot truncate the rows the sort was meant to surface.
  const ownFirst = assetId ? '(d.asset_id IS NOT NULL AND d.asset_id = ?) DESC,' : '';
  const orderParams = assetId ? [assetId] : [];

  res.json(await repo.all(
    `SELECT d.id, d.work_date, d.mechanic, d.description, d.hours, d.is_external, d.external_value,
            d.asset_id, a.code AS asset_code, a.registration AS asset_reg
       FROM job_daily_work d
       LEFT JOIN assets a ON a.id = d.asset_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY ${ownFirst} ${dateExpr('d.work_date')} DESC, d.id DESC
      LIMIT ${toInt(req.query.limit, 200)}`, ...params, ...orderParams));
}));

router.get('/unassigned/parts', requireAuth, asyncHandler(async (req, res) => {
  const repo = req.jobRepo;
  const pg = repo.client === 'postgres';
  const gid = await generalJobId(repo, await poolWorkshop(repo, req));
  const assetId = toInt(req.query.asset_id);
  const q = req.query.q && String(req.query.q).trim()
    ? '%' + String(req.query.q).trim().replace(/[\\%_]/g, (c) => '\\' + c) + '%' : null;
  const limit = toInt(req.query.limit, 200);
  const delivDateExpr = pg ? "CAST(NULLIF(CAST(g.delivery_date AS TEXT), '') AS DATE)" : "date(NULLIF(CAST(g.delivery_date AS TEXT), ''))";
  const issueDateExpr = pg
    ? "COALESCE(CAST(NULLIF(CAST(i.issue_date AS TEXT), '') AS DATE), CAST(p.created_at AS DATE))"
    : "COALESCE(date(NULLIF(CAST(i.issue_date AS TEXT), '')), date(p.created_at))";

  // Goods received against a request with no job, and never booked to one.
  const recParams = [];
  let recWhere = `m.job_id IS NULL AND NOT EXISTS (SELECT 1 FROM job_parts jp WHERE jp.mrn_line_id = ml.id)`;
  // Step 2c: your own workshops' receipts (a receipt is its request's workshop's, else its store's).
  recWhere += workshopReceiptFilter(repo, req.user, recParams);
  if (q) { recWhere += ` AND (COALESCE(g.description, ml.description) LIKE ? ESCAPE '\\' OR m.mrn_no LIKE ? ESCAPE '\\' OR g.grn_no LIKE ? ESCAPE '\\')`; recParams.push(q, q, q); }
  const receipts = await repo.all(
    `SELECT 'receipt' AS kind, g.id AS id, g.grn_no, m.mrn_no, m.asset_id,
            a.code AS asset_code, a.registration AS asset_reg,
            COALESCE(g.description, ml.description) AS description,
            g.qty, g.unit_price, ROUND(g.qty * COALESCE(g.unit_price, 0), 2) AS value,
            ${delivDateExpr} AS on_date, ml.category, ml.id AS mrn_line_id
       FROM grn g
       JOIN mrn_lines ml ON ml.id = g.mrn_line_id
       JOIN mrn m        ON m.id  = ml.mrn_id
       LEFT JOIN assets a ON a.id = m.asset_id
      WHERE ${recWhere}
      ORDER BY (m.asset_id IS NOT NULL AND m.asset_id = ?) DESC, ${delivDateExpr} DESC, g.id DESC
      LIMIT ${limit}`, ...recParams, assetId || 0);

  // Lines already booked, but to the catch-all rather than to a real job.
  let parts = [];
  if (gid) {
    const pParams = [gid];
    let pWhere = 'p.job_id = ?';
    if (q) {
      pWhere += ` AND (p.description LIKE ? ESCAPE '\\' OR i.min_no LIKE ? ESCAPE '\\' OR m.mrn_no LIKE ? ESCAPE '\\' OR g.grn_no LIKE ? ESCAPE '\\' OR g2.grn_no LIKE ? ESCAPE '\\' OR a.code LIKE ? ESCAPE '\\' OR a.registration LIKE ? ESCAPE '\\' OR a.ec_code LIKE ? ESCAPE '\\')`;
      pParams.push(q, q, q, q, q, q, q, q);
    }
    parts = await repo.all(
      `SELECT 'part' AS kind, p.id AS id,
              COALESCE(g.grn_no, g2.grn_no) AS grn_no,
              COALESCE(i.mrn_no, m.mrn_no) AS mrn_no,
              i.min_no,
              COALESCE(i.asset_id, m.asset_id) AS asset_id,
              a.code AS asset_code, a.registration AS asset_reg,
              p.description, p.qty, p.unit_price,
              ROUND(p.qty * COALESCE(p.unit_price, 0), 2) AS value,
              ${issueDateExpr} AS on_date,
              COALESCE(i.category, ml.category) AS category, p.mrn_line_id
         FROM job_parts p
         LEFT JOIN issues i ON (p.source_type = 'issue' AND i.id = p.source_id)
         LEFT JOIN mrn_lines ml ON ml.id = COALESCE(p.mrn_line_id, i.mrn_line_id)
         LEFT JOIN mrn m ON m.id = ml.mrn_id
         LEFT JOIN grn g ON g.id = i.grn_id
         LEFT JOIN grn g2 ON (p.source_type = 'grn' AND g2.id = p.source_id)
         LEFT JOIN assets a ON a.id = COALESCE(i.asset_id, m.asset_id)
        WHERE ${pWhere}
        ORDER BY (COALESCE(i.asset_id, m.asset_id) IS NOT NULL AND COALESCE(i.asset_id, m.asset_id) = ?) DESC, p.id DESC
        LIMIT ${limit}`, ...pParams, assetId || 0);
  }
  res.json({ receipts, parts, for_asset_id: assetId || null });
}));

/** Recompute the job that lost the rows, the job that gained them, and the vehicle months. */
async function settleAfterMove(repo, fromJobId, toJobId, toAssetId) {
  if (fromJobId && fromJobId !== toJobId) await costing.refreshJobTotalsAsync(repo, fromJobId);
  await costing.refreshJobTotalsAsync(repo, toJobId);
  // Cost that was on nobody's vehicle is now on this one, so its months have to be redrawn.
  for (const b of await costing.vehicleMonthsForJobAsync(repo, toJobId, toAssetId)) {
    await costing.recalcVehicleMonthAsync(repo, b.assetId, b.year, b.month);
  }
}

router.post('/:id/daily-work/attach', requireAuth, requireCap('jobs.dailywork'), mustOwn, jobAction('daily_work_attach', async (req, repo) => {
  const id = toInt(req.params.id);
  const job = await lockJobRow(repo, id);
  if (!job) return jobError(404, 'Job not found');
  { const g = await jobstate.checkAddAsync(repo, job, 'attach', { user: req.user }); if (!g.ok) return jobResult(g.body, g.status); }
  const gid = await generalJobId(repo, job.workshop_id);
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(toInt).filter(Boolean);
  if (!ids.length) return jobError(400, 'Pick at least one entry');

  // Only rows still sitting on the catch-all may be pulled across. Anything already on a real
  // job is somebody's costed work, and moving it from here would be a silent re-allocation.
  const rows = await repo.all(`SELECT * FROM job_daily_work WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id${repo.forUpdate}`, ...ids);
  const notFree = rows.filter((r) => r.job_id !== gid);
  if (rows.length !== ids.length || notFree.length) {
    return jobError(409, 'Some of those entries are already on a job card — reload and try again');
  }
  // Moving a line off the pool changes a signed-off day's daily work too.
  { const g = await checkJobDaysOpen(repo, rows.map((r) => r.work_date), job.workshop_id); if (!g.ok) return jobResult(g.body, g.status); }
  // Claiming a line for a card also settles which machine it was on — but only when the line does
  // not already say. A line that names a DIFFERENT vehicle from the card is somebody's record, and
  // overwriting it would erase the one signal that the wrong row is being attached.
  {
    for (const r of rows) {
      if (r.asset_id == null && job.asset_id) {
        await repo.run('UPDATE job_daily_work SET job_id = ?, asset_id = ? WHERE id = ?', id, job.asset_id, r.id);
      } else {
        await repo.run('UPDATE job_daily_work SET job_id = ? WHERE id = ?', id, r.id);
      }
    }
  }
  await settleAfterMove(repo, gid, id, job.asset_id);
  await repo.audit({ userId: req.user.id, entity: 'job_daily_work', entityId: id, action: 'attach',
    before: { job_id: gid }, after: { job_id: id, rows: rows.length } });
  return jobResult({ attached: rows.length, hours: rows.reduce((s, r) => s + (Number(r.hours) || 0), 0) });
}));

router.post('/:id/parts/attach', requireAuth, requireCap('jobs.parts'), mustOwn, jobAction('parts_attach', async (req, repo) => {
  const id = toInt(req.params.id);
  const job = await lockJobRow(repo, id);
  if (!job) return jobError(404, 'Job not found');
  { const g = await jobstate.checkAddAsync(repo, job, 'attach', { user: req.user }); if (!g.ok) return jobResult(g.body, g.status); }
  const gid = await generalJobId(repo, job.workshop_id);
  const grnIds = (Array.isArray(req.body.receipts) ? req.body.receipts : []).map(toInt).filter(Boolean);
  const partIds = (Array.isArray(req.body.parts) ? req.body.parts : []).map(toInt).filter(Boolean);
  if (!grnIds.length && !partIds.length) return jobError(400, 'Pick at least one item');

  const receiptSlots = grnIds.map(() => '?').join(',');
  const receiptParams = [...grnIds];
  const receiptScope = workshopReceiptFilter(repo, req.user, receiptParams);
  if (grnIds.length && repo.forUpdate) {
    // Lock the request lines before checking whether their receipts were claimed.
    // Multiple receipts can refer to the same line, so locking the GRN alone is insufficient.
    await repo.all(`SELECT ml.id FROM grn g JOIN mrn_lines ml ON ml.id = g.mrn_line_id JOIN mrn m ON m.id = ml.mrn_id
      WHERE g.id IN (${receiptSlots})${receiptScope} ORDER BY ml.id${repo.forUpdate} OF ml`, ...receiptParams);
  }
  const receipts = grnIds.length ? await repo.all(
    `SELECT g.id, g.qty, g.unit_price, COALESCE(g.description, ml.description) AS description, ml.id AS mrn_line_id
       FROM grn g JOIN mrn_lines ml ON ml.id = g.mrn_line_id JOIN mrn m ON m.id = ml.mrn_id
      WHERE g.id IN (${receiptSlots})${receiptScope}
        AND m.job_id IS NULL AND NOT EXISTS (SELECT 1 FROM job_parts jp WHERE jp.mrn_line_id = ml.id)`, ...receiptParams) : [];
  if (receipts.length !== grnIds.length) {
    return jobError(409, 'Some of those receipts are already on a job card — reload and try again');
  }
  const parts = partIds.length ? await repo.all(
    `SELECT * FROM job_parts WHERE id IN (${partIds.map(() => '?').join(',')}) AND job_id = ? ORDER BY id${repo.forUpdate}`, ...partIds, gid) : [];
  if (parts.length !== partIds.length) {
    return jobError(409, 'Some of those items are already on a job card — reload and try again');
  }

  const attachCtx = { buckets: new Map() };
  {
    for (const r of receipts) {
      // mrn_line_id is what keeps this receipt out of the unassigned list next time.
      await repo.run(`INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair, mrn_line_id)
           VALUES (?, 'grn', ?, ?, ?, ?, FALSE, ?)`,
      id, r.id, r.description, r.qty, r.unit_price, r.mrn_line_id);
    }
    for (const p of parts) {
      await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', id, p.id);
      await syncAttachedPart(repo, p, job, gid, attachCtx.buckets);
    }
  }
  await settleAfterMove(repo, parts.length ? gid : null, id, job.asset_id);
  for (const b of attachCtx.buckets.values()) {
    await costing.recalcVehicleMonthAsync(repo, b.assetId, b.year, b.month);
  }
  await repo.audit({ userId: req.user.id, entity: 'job_parts', entityId: id, action: 'attach',
    after: { receipts: receipts.length, moved: parts.length } });
  return jobResult({ attached: receipts.length + parts.length,
    value: [...receipts, ...parts].reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.unit_price) || 0), 0) });
}));

// ---- parts (bridge to Stores / Oil / external) ----------------------------

router.post(
  '/:id/parts',
  requireAuth,
  requireCap('jobs.parts'),
  mustOwn,
  jobAction('part_create', async (req, repo) => {
    const id = toInt(req.params.id);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    { const g = await jobstate.checkAddAsync(repo, job, 'part', { user: req.user }); if (!g.ok) return jobResult(g.body, g.status); }
    const b = req.body;
    require_(b, ['source_type', 'description']);
    const info = await repo.run(
      `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      b.source_type,
      toInt(b.source_id),
      b.description,
      toNum(b.qty, 1),
      b.unit_price === undefined || b.unit_price === null || b.unit_price === '' ? null : toNum(b.unit_price),
      repo.client === 'postgres' ? !!b.is_external_repair : b.is_external_repair ? 1 : 0
    );
    await costing.refreshJobTotalsAsync(repo, id);
    await repo.audit({ userId: req.user.id, entity: 'job_parts', entityId: info.lastInsertRowid, action: 'create' });
    return jobResult(await repo.get('SELECT * FROM job_parts WHERE id = ?', info.lastInsertRowid), 201);
  })
);

router.patch(
  '/:id/parts/:partId',
  requireAuth,
  requireCap('jobs.parts'),
  mustOwn,
  jobAction('part_price', async (req, repo) => {
    const id = toInt(req.params.id);
    const partId = toInt(req.params.partId);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    { const g = await jobstate.checkAddAsync(repo, job, 'price', { user: req.user }); if (!g.ok) return jobResult(g.body, g.status); }
    const b = req.body;
    if (b.unit_price !== undefined) await repo.run('UPDATE job_parts SET unit_price = ? WHERE id = ? AND job_id = ?', b.unit_price === '' || b.unit_price === null ? null : toNum(b.unit_price), partId, id);
    if (b.qty !== undefined) await repo.run('UPDATE job_parts SET qty = ? WHERE id = ? AND job_id = ?', toNum(b.qty, 1), partId, id);
    await costing.refreshJobTotalsAsync(repo, id);
    const part = await repo.get('SELECT * FROM job_parts WHERE id = ? AND job_id = ?', partId, id);
    return part ? jobResult(part) : jobError(404, 'Item not found on this job');
  })
);

router.delete(
  '/:id/parts/:partId',
  requireAuth,
  requireCap('jobs.parts'),
  mustOwn,
  jobAction('part_detach', async (req, repo) => {
    const id = toInt(req.params.id);
    const partId = toInt(req.params.partId);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    { const g = await jobstate.checkAddAsync(repo, job, 'part', { user: req.user }); if (!g.ok) return jobResult(g.body, g.status); }
    const row = await repo.get('SELECT * FROM job_parts WHERE id = ? AND job_id = ?', partId, id);
    if (!row) return jobError(404, 'Item not found on this job');

    const gid = isGeneralJob(job) ? id : await generalJobId(repo, job.workshop_id, { create: true });
    const unlink = gid !== id;
    const settle = await settleAfterDetach(repo, job, unlink ? gid : null);

    // MOVED to the catch-all, not deleted — including receipt-sourced lines, which is the case
    // worth being careful about. Deleting one would drop its job_parts row, and a receipt with no
    // job_parts row carrying its mrn_line_id is how the pool decides something is unclaimed — so
    // it would come back as a *receipt* while the row that recorded the price and quantity was
    // gone. Moving it keeps one row, in one pool, with its figures intact. It also works when the
    // request DOES name a job (mrn.job_id set), where deleting would return it to nothing at all.
    if (unlink) await repo.run('UPDATE job_parts SET job_id = ? WHERE id = ?', gid, partId);
    else await repo.run('DELETE FROM job_parts WHERE id = ?', partId);
    await settle();

    await repo.audit({ userId: req.user.id, entity: 'job_parts', entityId: partId,
      action: unlink ? 'unlink' : 'delete', before: { job_id: id }, after: unlink ? { job_id: gid } : null });
    return jobResult({ ok: true, unlinked: !!unlink,
      message: unlink ? 'Moved to unassigned parts' : 'Item deleted' });
  })
);

// ---- edit the card itself --------------------------------------------------
// Vehicle, description and type. Description is free text; the other two move money, so each
// carries a guard: reassigning the vehicle re-points the job's costs (and has to respect the
// one-open-card-per-vehicle rule), and switching to a service job swaps the labour basis from
// hours × rate to a single flat charge.
router.patch(
  '/:id',
  requireAuth,
  requireCap('jobs.edit'),
  mustOwn,
  asyncHandler(async (req, res) => {
    const result = await req.jobRepo.tx(async (repo) => {
    const pg = repo.client === 'postgres';
    const reply = (status, body) => ({ status, body });
    const id = toInt(req.params.id);
    const job = await repo.get(`SELECT * FROM job_cards WHERE id = ?${repo.forUpdate}`, id);
    if (!job) return reply(404, { error: 'Job not found' });
    { const g = await jobstate.checkAddAsync(repo, job, 'edit', { user: req.user }); if (!g.ok) return reply(g.status, g.body); }

    const b = req.body || {};
    const sets = [];
    const params = [];
    const before = { asset_id: job.asset_id, description: job.description, type: job.type, workshop_id: job.workshop_id };
    const warnings = [];

    // -- workshop (who does the repair)
    let newWorkshopId;
    let handoverReason = null;
    let pgHandoverPlan = null;
    if (b.workshop_id !== undefined && Number(b.workshop_id) !== Number(job.workshop_id)) {
      // A finished card stays with the workshop that did the work: its cost is already reported there.
      if (jobstate.isFinal(job.status)) return reply(409, { error: 'A closed job card stays with the workshop that did the work.' });
      if (pg) {
        const jobHandoverPg = require('../lib/job_handover_pg');
        pgHandoverPlan = await jobHandoverPg.prepareHandoverPg(repo, job, b);
        newWorkshopId = pgHandoverPlan.newWorkshopId;
        handoverReason = pgHandoverPlan.handoverReason;
      } else {
        newWorkshopId = workshops.mustBeActive(b.workshop_id).id;
        // Stage 7: sending a card to another workshop needs a reason, kept with the card (S7-D6).
        handoverReason = require('../lib/operations').handoverReason(b);
      }
      sets.push('workshop_id = ?'); params.push(newWorkshopId);
    }

    // -- description
    if (b.description !== undefined) {
      const d = String(b.description || '').trim();
      if (!d) return reply(400, { error: 'Description cannot be empty' });
      sets.push('description = ?'); params.push(d);
    }

    // -- type
    let newType = null;
    if (b.type !== undefined && b.type !== job.type) {
      newType = String(b.type || '').trim();
      if (!JOB_TYPES.includes(newType)) return reply(400, { error: `Type must be one of: ${JOB_TYPES.join(', ')}` });
      // A service job's labour is ONE flat charge, so the daily-work hours stop counting the
      // moment the type changes. Say how much is at stake and make the caller confirm.
      if (newType === 'service' && job.flat_labour == null) {
        const hoursCost = (await costing.computeJobCostAsync(repo, id)).labour_cost;
        if (hoursCost > 0 && !b.confirm_type_change) {
          return reply(409, {
            error: `Switching to a service job replaces the daily-work labour with a single flat charge. `
                 + `Rs ${hoursCost.toLocaleString()} of hours-based labour will stop counting until you set the flat amount.`,
            labour_at_risk: hoursCost, needs_confirm: true,
          });
        }
        if (hoursCost > 0) warnings.push(`Rs ${hoursCost.toLocaleString()} of hours-based labour no longer counts — set the service flat labour.`);
      }
      const letter = newType === 'service' ? 'S' : (newType === 'fabrication' ? 'F' : 'R');
      if (job.job_no && !String(job.job_no).includes('/' + letter + '/')) {
        warnings.push(`Job number ${job.job_no} keeps its original letter — it is on the printed paperwork, so it is not renumbered.`);
      }
      sets.push('type = ?'); params.push(newType);
    }

    // -- vehicle
    let newAssetId;
    if (b.asset_id !== undefined) {
      newAssetId = toInt(b.asset_id) || null;
      if (newAssetId !== job.asset_id) {
        if (newAssetId) {
          const a = await repo.get('SELECT id FROM assets WHERE id = ?', newAssetId);
          if (!a) return reply(400, { error: 'Unknown vehicle' });
          // Moving an OPEN card onto a vehicle is opening a job for that vehicle.
          if (jobstate.isOpen(job.status)) {
            const guard = await jobstate.checkOneOpenJobAsync(repo, newAssetId, { excludeJobId: id });
            if (!guard.ok) {
              return reply(409, {
                error: `Cannot move to that vehicle — ${guard.blocking.job_no} is already open for it.`,
                blocking_job: guard.blocking,
              });
            }
          }
        }
        sets.push('asset_id = ?'); params.push(newAssetId);
      } else newAssetId = undefined;
    }

    // -- driver & contact & meter reading
    if (b.driver_name !== undefined) {
      sets.push('driver_name = ?');
      params.push(String(b.driver_name || '').trim() || null);
    }
    if (b.contact_no !== undefined || b.contact_number !== undefined) {
      sets.push('contact_no = ?');
      params.push(String(b.contact_no !== undefined ? b.contact_no : b.contact_number || '').trim() || null);
    }
    if (b.meter_reading !== undefined) {
      sets.push('meter_reading = ?');
      params.push(String(b.meter_reading || '').trim() || null);
    }

    if (!sets.length) return reply(200, { ...await loadJobAsync(repo, id), warnings });

    // Cross-schema PostgreSQL workshop handover (e.g. CW <-> MTR):
    // atomically relocate the job card + child rows to the destination schema.
    if (pg && pgHandoverPlan && pgHandoverPlan.mode === 'cross_schema') {
      const jobHandoverPg = require('../lib/job_handover_pg');
      const overrides = {};
      if (b.description !== undefined) overrides.description = String(b.description || '').trim();
      if (newType !== null) overrides.type = newType;
      if (newAssetId !== undefined) overrides.asset_id = newAssetId;
      if (b.driver_name !== undefined) overrides.driver_name = String(b.driver_name || '').trim() || null;
      if (b.contact_no !== undefined || b.contact_number !== undefined) {
        overrides.contact_no = String(b.contact_no !== undefined ? b.contact_no : b.contact_number || '').trim() || null;
      }
      if (b.meter_reading !== undefined) overrides.meter_reading = String(b.meter_reading || '').trim() || null;

      const xfer = await jobHandoverPg.executeCrossSchemaHandoverPg(repo, job, pgHandoverPlan, overrides, req.user);
      if (!xfer.ok) return reply(xfer.status, xfer.body);
      const after = {
        asset_id: newAssetId !== undefined ? newAssetId : job.asset_id,
        description: b.description,
        type: newType,
        workshop_id: newWorkshopId,
        moved_from_schema: xfer.srcSchema,
        moved_to_schema: xfer.dstSchema,
        new_job_id: xfer.newJobId,
      };
      await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: xfer.newJobId, action: 'handover', before, after, reason: handoverReason });
      return {
        ...reply(200, {
          ...xfer.transferredJob,
          handed_over: true,
          previous_job_id: id,
          from_schema: xfer.srcSchema,
          to_schema: xfer.dstSchema,
          warnings,
        }),
        changed: true,
      };
    }

    // Buckets the job's money sits in BEFORE the move — they have to be recomputed after it,
    // or the vehicle it left keeps costs it no longer has.
    const oldBuckets = newAssetId !== undefined ? await costing.vehicleMonthsForJobAsync(repo, id, job.asset_id) : [];

      await repo.run(`UPDATE job_cards SET ${sets.join(', ')}, updated_at = ${repo.now()} WHERE id = ?`, ...params, id);
      if (newWorkshopId !== undefined) await repo.run('INSERT INTO job_workshop_moves (job_id, from_workshop_id, to_workshop_id, reason, moved_by) VALUES (?, ?, ?, ?, ?)', id, job.workshop_id, newWorkshopId, handoverReason, req.user.id);
      if (newAssetId !== undefined) {
        // The issues were raised against whatever vehicle the card named, so they follow it.
        await repo.run('UPDATE issues SET asset_id = ? WHERE job_id = ?', newAssetId, id);
        await repo.run('UPDATE stock_moves SET asset_id = ? WHERE job_id = ?', newAssetId, id);
      }

    await costing.refreshJobTotalsAsync(repo, id);
    if (newAssetId !== undefined) {
      for (const b2 of oldBuckets) await costing.recalcVehicleMonthAsync(repo, b2.assetId, b2.year, b2.month);
      for (const b2 of await costing.vehicleMonthsForJobAsync(repo, id, newAssetId)) await costing.recalcVehicleMonthAsync(repo, b2.assetId, b2.year, b2.month);
    }

    const after = { asset_id: newAssetId !== undefined ? newAssetId : job.asset_id, description: b.description, type: newType,
      workshop_id: newWorkshopId !== undefined ? newWorkshopId : job.workshop_id };
    await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'edit', before, after, reason: handoverReason || req.body.reason || null });
    return { ...reply(200, { ...await loadJobAsync(repo, id), warnings }), changed: true };
    });
    if (result.changed) notifyJob(result.body.id, 'edit');
    return sendMutation(res, result);
  })
);

// ---- service flat labour --------------------------------------------------

router.patch(
  '/:id/flat-labour',
  requireAuth,
  requireCap('jobs.flat_labour'),
  mustOwn,
  jobAction('set_flat_labour', async (req, repo) => {
    const id = toInt(req.params.id);
    const job = await lockJobRow(repo, id);
    if (!job) return jobError(404, 'Job not found');
    const guard = await jobstate.checkAddAsync(repo, job, 'price', { user: req.user });
    if (!guard.ok) return jobResult(guard.body, guard.status);
    if (job.type !== 'service') return jobError(400, 'Flat labour applies to service jobs only');
    const amount = req.body.flat_labour === '' || req.body.flat_labour == null ? null : toNum(req.body.flat_labour);
    await repo.run('UPDATE job_cards SET flat_labour = ? WHERE id = ?', amount, id);
    await costing.refreshJobTotalsAsync(repo, id);
    await repo.audit({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'set_flat_labour', after: { flat_labour: amount } });
    return jobResult(await loadJobAsync(repo, id));
  }, (_req, job) => notifyJob(job.id, 'set_flat_labour'))
);

// ---- cost breakdown -------------------------------------------------------

router.get(
  '/:id/cost',
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    const repo = req.jobRepo;
    const job = await repo.get('SELECT id FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json({ cost: await costing.reconciledCostAsync(repo, id), readiness: await costing.closureReadinessAsync(repo, id) });
  })
);

// ---- section-wise photo inspections (Before Work & After Work) ------------

async function auditInspection(repo, entry) {
  await repo.audit(entry);
  try {
    emitter.notify(entry.entity, entry.action, { id: entry.entityId, reason: null, actor_id: entry.userId });
  } catch (_) { /* notify is advisory */ }
}

router.get(
  '/:id/inspections',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = toInt(req.params.id);
    const repo = req.jobRepo;
    const job = await repo.get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const readOnly = (repo.client === 'sqlite' && scope.isReadOnly(req.user, job.workshop_id))
      || (!isAdmin(req.user) && !hasCap(req.user, ...INSPECTION_WRITE_CAPS));
    res.json(await jobInspections.getJobInspectionDataAsync(repo, id, { job, readOnly }));
  })
);

router.post(
  '/:id/inspections/:stage/:section/photos',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  parseInspectionMultipart('photos'),
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const id = toInt(req.params.id);
    const { stage, section } = req.params;
    const b = req.body || {};

    const multipartFiles = [];
    if (req.file) multipartFiles.push(req.file);
    if (req.files && Array.isArray(req.files.photos)) multipartFiles.push(...req.files.photos);
    if (req.files && Array.isArray(req.files.photo)) multipartFiles.push(...req.files.photo);

    const saved = [];
    if (multipartFiles.length) {
      const captions = Array.isArray(b.captions) ? b.captions : null;
      for (const [idx, f] of multipartFiles.entries()) {
        const cap = captions ? captions[idx] : (b.caption || '');
        const p = await jobInspections.saveInspectionPhotoAsync(repo, {
          jobCardId: id,
          stage,
          section,
          buffer: f.buffer,
          filename: f.originalname,
          mimeType: f.mimetype,
          caption: cap,
          userId: req.user.id,
        });
        saved.push(p);
      }
    } else if (Array.isArray(b.photos) && b.photos.length) {
      for (const item of b.photos) {
        if (!item) continue;
        const p = await jobInspections.saveInspectionPhotoAsync(repo, {
          jobCardId: id,
          stage,
          section,
          dataUrl: item.dataUrl || item.data_url || item.image || item.photo,
          filename: item.filename || item.file_name || 'inspection.jpg',
          mimeType: item.mimeType || item.mime_type || '',
          caption: item.caption || b.caption || '',
          userId: req.user.id,
        });
        saved.push(p);
      }
    } else if (b.dataUrl || b.data_url || b.image || b.photo) {
      const p = await jobInspections.saveInspectionPhotoAsync(repo, {
        jobCardId: id,
        stage,
        section,
        dataUrl: b.dataUrl || b.data_url || b.image || b.photo,
        filename: b.filename || b.file_name || 'inspection.jpg',
        mimeType: b.mimeType || b.mime_type || '',
        caption: b.caption || '',
        userId: req.user.id,
      });
      saved.push(p);
    } else {
      return res.status(400).json({ error: 'Please select or capture at least one photo.' });
    }

    await auditInspection(repo, {
      userId: req.user.id,
      entity: 'job_card_inspection',
      entityId: id,
      action: 'upload_photo',
      after: { stage: String(stage).toUpperCase(), section: String(section).toUpperCase(), count: saved.length },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_photo_uploaded', stage, section });
    const inspections = await jobInspections.getJobInspectionDataAsync(repo, id);
    res.status(201).json({ ok: true, photos: saved, photo: saved[0], inspections });
  })
);

router.put(
  '/:id/inspections/:stage/:section/notes',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const id = toInt(req.params.id);
    const { stage, section } = req.params;
    const notes = (req.body && (req.body.notes ?? req.body.remarks)) || '';
    const record = await jobInspections.saveSectionNotesAsync(repo, {
      jobCardId: id,
      stage,
      section,
      notes,
      userId: req.user.id,
    });
    await auditInspection(repo, {
      userId: req.user.id,
      entity: 'job_card_inspection',
      entityId: id,
      action: 'save_notes',
      after: { stage: record.stage, section: record.section },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_notes_updated', stage: record.stage, section: record.section });
    const inspections = await jobInspections.getJobInspectionDataAsync(repo, id);
    res.json({ ok: true, record, inspections });
  })
);

router.patch(
  '/:id/inspections/photos/:photoId',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const id = toInt(req.params.id);
    const photoId = toInt(req.params.photoId);
    const caption = (req.body && req.body.caption) || '';
    const photo = await jobInspections.updatePhotoCaptionAsync(repo, { jobCardId: id, photoId, caption });
    await auditInspection(repo, {
      userId: req.user.id,
      entity: 'job_card_inspection_photo',
      entityId: photoId,
      action: 'update_caption',
      after: { job_card_id: id, caption: photo.caption },
    });
    res.json({ ok: true, photo });
  })
);

router.post(
  '/:id/inspections/photos/:photoId/retake',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  parseInspectionMultipart('photo'),
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const id = toInt(req.params.id);
    const photoId = toInt(req.params.photoId);
    const b = req.body || {};
    const f = req.file || (req.files && ((req.files.photo && req.files.photo[0]) || (req.files.photos && req.files.photos[0]))) || null;

    if (!f && !(b.dataUrl || b.data_url || b.image || b.photo)) {
      return res.status(400).json({ error: 'Please capture or choose a replacement photo.' });
    }

    const updated = await jobInspections.retakeInspectionPhotoAsync(repo, {
      jobCardId: id,
      photoId,
      buffer: f ? f.buffer : null,
      dataUrl: f ? null : (b.dataUrl || b.data_url || b.image || b.photo),
      filename: f ? f.originalname : (b.filename || b.file_name || 'retake.jpg'),
      mimeType: f ? f.mimetype : (b.mimeType || b.mime_type || ''),
      caption: b.caption !== undefined ? b.caption : undefined,
      userId: req.user.id,
    });

    await auditInspection(repo, {
      userId: req.user.id,
      entity: 'job_card_inspection_photo',
      entityId: photoId,
      action: 'retake_photo',
      after: { job_card_id: id, stage: updated.stage, section: updated.section },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_photo_retaken', photo_id: photoId });
    const inspections = await jobInspections.getJobInspectionDataAsync(repo, id);
    res.json({ ok: true, photo: updated, inspections });
  })
);

router.delete(
  '/:id/inspections/photos/:photoId',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  asyncHandler(async (req, res) => {
    const repo = req.jobRepo;
    const id = toInt(req.params.id);
    const photoId = toInt(req.params.photoId);
    const out = await jobInspections.deleteInspectionPhotoAsync(repo, { jobCardId: id, photoId });
    await auditInspection(repo, {
      userId: req.user.id,
      entity: 'job_card_inspection_photo',
      entityId: photoId,
      action: 'delete_photo',
      after: { job_card_id: id, stage: out.stage, section: out.section },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_photo_deleted', photo_id: photoId });
    const inspections = await jobInspections.getJobInspectionDataAsync(repo, id);
    res.json({ ...out, inspections });
  })
);

module.exports = router;
