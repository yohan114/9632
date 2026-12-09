'use strict';

const express = require('express');
const multer = require('multer');
const { get, all, run, tx } = require('../db');
const { requireAuth, requireCap, hasCap } = require('../lib/auth');
// The segregation-of-duties checks below exempt the admin. isAdmin() is the one admin test: routes
// no longer check role names (Stage 1).
const { isAdmin } = require('../lib/access_rules');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const audit = require('../lib/audit');
const aliases = require('../lib/aliases');
const mechanics = require('../lib/mechanics');
const jobstate = require('../lib/jobstate');
const closeLib = require('../lib/job_close');
const approvalLimits = require('../lib/approval_limits');
const attendance = require('../lib/attendance');
const costing = require('../lib/costing');
const jobno = require('../lib/jobno');
const workshops = require('../lib/workshops');
const scope = require('../lib/scope');
const emitter = require('../lib/emitter');
const standIn = require('../lib/stand_in');
const adminInterchange = require('../lib/admin_interchange');
const siteAttribution = require('../lib/site_attribution');
const chainPipeline = require('../lib/chain_pipeline');
const jobInspections = require('../lib/job_inspections');
const { validate, z } = require('../middleware/validate');
const jobIdValidation = validate({ params: z.object({ id: z.coerce.number().int().positive() }) });
const transitionValidation = validate({ params: z.object({ id: z.coerce.number().int().positive() }), body: z.object({ to: z.string().trim().min(1).max(40), reason: z.string().max(2000).optional() }).passthrough() });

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
router.param('id', scope.jobReadParam);

const mustOwn = (req, res, next) => {
  const no = scope.jobRefusal(req.user, toInt(req.params.id));
  if (no) return res.status(403).json(no);
  if (typeof next === 'function') return next();
};

// Order by the job number itself — YYYY/M/(R|S)/seq — newest first: year, then month,
// then the sequence number (xxx), all compared numerically (so 12 > 6 and 383 > 59).
const JOB_NO_ORDER = `
  CAST(substr(j.job_no, 1, instr(j.job_no, '/') - 1) AS INTEGER) DESC,
  CAST(substr(substr(j.job_no, instr(j.job_no, '/') + 1), 1,
              instr(substr(j.job_no, instr(j.job_no, '/') + 1), '/') - 1) AS INTEGER) DESC,
  CAST(substr(j.job_no, instr(j.job_no, '/R/') + instr(j.job_no, '/S/') + 3) AS INTEGER) DESC,
  j.id DESC`;
// Same ordering applied to the outer query of the one-per-asset wrapper, where the rows
// have already lost their `j.` prefix.
const JOB_NO_ORDER_FLAT = JOB_NO_ORDER.replace(/\bj\./g, '');

// ---- helpers --------------------------------------------------------------

// The sequence runs through the YEAR, not the month — see src/lib/jobno.js. Shared with
// routes/jobrequests.js, which used to keep its own copy of this.
const jobNo = (type) => jobno.nextJobNo(type);

function loadJob(id) {
  return get(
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
  asyncHandler((req, res) => {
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
    const own = (req.query.mine === '1' || req.query.mine_only === '1')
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
      clauses.push('(' + ors.join(' OR ') + ')');
    }
    // Date filters on the job date. requested_at is stored 'YYYY-MM-DD…' for both
    // imported history and live jobs, so substr() slices the year / month out.
    // Filter by the YEAR and MONTH encoded in the job number (YYYY/M/…), matching the sort.
    if (req.query.year) {
      clauses.push("substr(j.job_no, 1, instr(j.job_no, '/') - 1) = ?");
      params.push(String(req.query.year));
    }
    if (req.query.month) {
      clauses.push("CAST(substr(substr(j.job_no, instr(j.job_no, '/') + 1), 1, instr(substr(j.job_no, instr(j.job_no, '/') + 1), '/') - 1) AS INTEGER) = ?");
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
      ? all(
        `SELECT * FROM (
            SELECT ${cols},
                   ROW_NUMBER() OVER (PARTITION BY COALESCE(j.asset_id, -j.id)
                                          ORDER BY ${JOB_NO_ORDER}) AS rn,
                   CASE WHEN j.asset_id IS NULL THEN 0 ELSE (
                     SELECT COUNT(*) - 1 FROM job_cards s
                      WHERE s.asset_id = j.asset_id
                        AND ${jobstate.openSql('s')}) END AS open_siblings
              ${from}
             ${where})
          WHERE rn = 1
          ORDER BY ${JOB_NO_ORDER_FLAT}
          LIMIT ${limit}`,
        ...params
      )
      : all(
        `SELECT ${cols} ${from} ${where} ORDER BY ${JOB_NO_ORDER} LIMIT ${limit}`,
        ...params
      );
    for (const r of rows) {
      r.read_only = scope.isReadOnly(req.user, r.workshop_id);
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
    if (req.query.include_blockers === '1') {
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
  validate({ body: z.object({ job_request_id: z.coerce.number().int().positive().optional(), take_in: z.coerce.boolean().optional(), workshop_id: z.coerce.number().int().positive().optional() }).passthrough() }),
  asyncHandler((req, res) => {
    const b = req.body;
    const jrId = toInt(b.job_request_id);
    if (!jrId) {
      return res.status(400).json({
        error: 'A job card is opened from an approved job request. Pick the request it is for.',
        needs_job_request: true,
      });
    }

    const jr = get('SELECT * FROM job_requests WHERE id = ?', jrId);
    if (!jr) return res.status(404).json({ error: 'Job request not found' });

    // Fabrication open_card gate: only users holding fabrication.open_card may open a fabrication card
    if (jr.type === 'fabrication') {
      if (!hasCap(req.user, 'fabrication.open_card') && !isAdmin(req.user)) {
        return res.status(403).json({ error: 'Permission denied: fabrication.open_card required to open a fabrication job card.' });
      }
    } else {
      if (!hasCap(req.user, 'jobs.create') && !isAdmin(req.user)) {
        return res.status(403).json({ error: 'Permission denied: jobs.create required.' });
      }
    }

    // Stage 3: another workshop's request is out of reach, the same test the job request routes make.
    const outOfReach = scope.jobRequestRefusal(req.user, jrId);
    if (outOfReach) return res.status(outOfReach.status || 403).json(outOfReach);
    if (jr.approval_status !== 'approved') {
      const waiting = {
        requested: 'it is still waiting for the Transport Manager to certify it',
        certified: 'it is still waiting for the Operational Manager to approve it',
        rejected: 'it was rejected',
      }[jr.approval_status] || `its approval status is "${jr.approval_status}"`;
      return res.status(409).json({
        error: `Job request ${jr.jr_no} cannot be opened as a job card yet — ${waiting}.`,
        approval_status: jr.approval_status,
      });
    }
    // Already opened: say which card, so the answer is a link rather than a second card.
    const already = jr.job_id ? get('SELECT id, job_no, status FROM job_cards WHERE id = ?', jr.job_id) : null;
    if (already) {
      return res.status(409).json({
        error: `Job request ${jr.jr_no} already has job card ${already.job_no}.`,
        job: already,
      });
    }
    // The vehicle is the master key — a card that points at nothing cannot roll a cost up to an
    // asset. An unresolved request names its vehicle only as text, waiting in the Alias Queue.
    if (!jr.asset_id && (jr.type !== 'fabrication' || (jr.work_target !== 'general' && jr.fabrication_kind !== 'new'))) {
      return res.status(409).json({
        error: `Job request ${jr.jr_no} has no vehicle linked yet — link its vehicle in the Alias Queue first.`,
        unlinked_asset: true,
      });
    }
    // One open card per vehicle. This is where the rule bites now: approving a request no longer
    // makes a card, so there is nothing to block until the workshop opens one.
    const guard = jr.asset_id ? jobstate.checkOneOpenJob(jr.asset_id) : { ok: true };
    if (!guard.ok) return res.status(409).json({ error: guard.error, blocking_job: guard.blocking });

    // The workshop that does the repair: the one chosen, else the request's own, else the opener's.
    const workshopId = b.workshop_id ? workshops.forNew(req.user, b.workshop_id)
      : (jr.workshop_id || workshops.forNew(req.user, null));
    // The workshop's own note goes UNDER the requested work, never over it.
    const note = String(b.note || '').trim();
    const description = note ? `${String(jr.description || '').trim()}\n\nWorkshop note: ${note}`.trim() : jr.description;
    const type = jr.type === 'service' ? 'service' : (jr.type === 'fabrication' ? 'fabrication' : 'repair');
    const takeIn = (b.take_in === true || b.take_in === 1 || b.take_in === '1') && hasCap(req.user, 'jobs.assign_workshop');

    const no = jobNo(type);
    const reqDateVal = jr.req_date || new Date().toISOString().slice(0, 10);
    const jcSiteAttr = siteAttribution.resolveSiteAtDate(jr.asset_id, reqDateVal, {
      explicitProjectId: toInt(b.project_id) || jr.project_id,
      jobRequestId: jr.id,
      siteText: b.site,
    });
    const jobId = tx(() => {
      const info = run(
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
      const id = info.lastInsertRowid;
      // Both approvals mirrored onto the card's own trail — they were given on the request, and
      // this is where anyone reading the card looks for them.
      const certRow = get(`SELECT approver_id FROM job_request_approvals WHERE job_request_id = ? AND stage = 'certify' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, jr.id);
      const appRow = get(`SELECT approver_id FROM job_request_approvals WHERE job_request_id = ? AND stage = 'approve' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, jr.id);
      run(`INSERT INTO job_approvals (job_id, role, approver_id, decision, reason) VALUES (?, 'transport_manager', ?, 'approved', ?)`,
        id, certRow ? certRow.approver_id : null, `Certified via Job Request ${jr.jr_no}${jr.certified_by ? ' by ' + jr.certified_by : ''}`);
      run(`INSERT INTO job_approvals (job_id, role, approver_id, decision, reason) VALUES (?, 'operational_manager', ?, 'approved', ?)`,
        id, appRow ? appRow.approver_id : null, `Approved via Job Request ${jr.jr_no}${jr.approved_by ? ' by ' + jr.approved_by : ''}`);
      // The reverse pointer the rest of the system reads (jobs_flow, the dashboard, the reports and
      // the printable request). Both are written here, together, so they cannot disagree.
      run('UPDATE job_requests SET job_id = ? WHERE id = ?', id, jr.id);
      return id;
    });
    costing.refreshJobTotals(jobId);
    audit.record({ userId: req.user.id, entity: 'job_card', entityId: jobId, action: 'create',
      after: { job_no: no, workshop_id: workshopId, job_request_id: jr.id, jr_no: jr.jr_no, status: takeIn ? 'IN_WORKSHOP' : 'APPROVED_OPERATIONS' } });
    emitter.emit('job_updated', { job_id: jobId, action: 'create' });
    emitter.emit('dashboard_refresh', { reason: 'job_create' });
    res.status(201).json({ job: loadJob(jobId), request: get('SELECT id, jr_no FROM job_requests WHERE id = ?', jr.id) });
  })
);

// ---- vehicle conflicts ----------------------------------------------------
// Vehicles carrying more than one open card. These predate the one-open-card rule
// (which only stops NEW ones), so this is the backlog to work off. Registered
// before '/:id' so the literal path isn't swallowed by the param route.
router.get(
  '/duplicates',
  asyncHandler((req, res) => {
    const vehicles = jobstate.duplicateOpenJobs({ workshopId: scope.reach(req.user) });
    res.json({
      vehicles,
      vehicle_count: vehicles.length,
      job_count: vehicles.reduce((n, v) => n + v.open_count, 0),
    });
  })
);

// Stuck REQUESTED cards: the list with a suggestion for each, and applying what a person chose
// (src/lib/job_review.js). Nothing changes on its own. Registered before '/:id'.
router.get('/review/stuck', requireAuth, requireCap('jobs.triage'), asyncHandler((req, res) => {
  // Stage 3: someone outside head office reviews their own workshop's cards only.
  res.json(require('../lib/job_review').listStuck({ workshopId: scope.reach(req.user) }));
}));

router.post('/review/apply', requireAuth, requireCap('jobs.triage'), validate({ body: z.object({ actions: z.array(z.object({ job_id: z.coerce.number().int().positive(), action: z.string().trim().min(1) }).passthrough()).min(1), reason: z.string().optional() }).passthrough() }), asyncHandler((req, res) => {
  for (const a of (Array.isArray(req.body.actions) ? req.body.actions : [])) {
    const no = scope.jobRefusal(req.user, toInt(a && a.job_id));
    if (no) return res.status(403).json(no);
  }
  let done;
  try {
    done = require('../lib/job_review').applyReview(req.body.actions, {
      userId: req.user.id, user: req.user, reason: req.body.reason,
      approvalRole: hasCap(req.user, 'jobs.approve_operations') ? 'operational_manager' : 'transport_manager' });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message, problems: (e.extra && e.extra.problems) || [] });
    throw e;
  }
  for (const j of done.jobs) {
    audit.record({ userId: req.user.id, entity: 'job_card', entityId: j.id,
      action: j.action === 'reject' ? 'review_reject' : 'review_close',
      before: { status: 'REQUESTED' }, after: { status: j.action === 'reject' ? 'REJECTED' : 'CLOSED', completed_at: j.date },
      reason: req.body.reason, notify: false });
  }
  emitter.emit('dashboard_refresh', { reason: 'job_review' });
  res.json(done);
}));

// Partial close and reopen requests: on or off (jobstate.partialCloseEnabled). Registered before '/:id'.
router.get('/close-settings', asyncHandler((_req, res) => res.json({ partial_close_enabled: jobstate.partialCloseEnabled() })));
router.put('/close-settings', requireAuth, requireCap('jobs.settings'), asyncHandler((req, res) => {
  const before = jobstate.partialCloseEnabled();
  const on = closeLib.setEnabled(!!(req.body && (req.body.partial_close_enabled === true || req.body.partial_close_enabled === 1 || req.body.partial_close_enabled === '1')));
  audit.record({ userId: req.user.id, entity: 'settings', action: 'partial_close_switch', before: { partial_close_enabled: before }, after: { partial_close_enabled: on } });
  res.json({ partial_close_enabled: on });
}));

// Reopen requests waiting for a decision (the job card shows its own; this is the queue).
router.get('/reopen-requests', requireAuth, requireCap('jobs.reopen'), asyncHandler((req, res) => {
  res.json(closeLib.pendingRequests({ excludeRequester: isAdmin(req.user) ? null : req.user.id, workshopId: scope.reach(req.user) }));
}));

router.post('/reopen-requests/:rid/:decision', requireAuth, requireCap('jobs.reopen'), validate({ params: z.object({ rid: z.coerce.number().int().positive(), decision: z.enum(['approve', 'refuse']) }), body: z.object({ note: z.string().max(2000).optional() }).passthrough() }), asyncHandler((req, res) => {
  const decision = req.params.decision;
  if (decision !== 'approve' && decision !== 'refuse') return res.status(404).json({ error: 'Not found' });
  const asked = get('SELECT job_id FROM job_reopen_requests WHERE id = ?', toInt(req.params.rid));
  const no = asked && scope.jobRefusal(req.user, asked.job_id);
  if (no) return res.status(403).json(no);
  let out;
  try {
    out = closeLib.decideReopen(toInt(req.params.rid), { user: req.user, approve: decision === 'approve', note: (req.body || {}).note, isAdmin: isAdmin(req.user) });
  } catch (e) {
    if (e.status && e.extra && e.extra.blocking_job) return res.status(e.status).json({ error: e.message, blocking_job: e.extra.blocking_job });
    throw e;
  }
  const r = out.request;
  audit.record({ userId: req.user.id, entity: 'job_reopen_request', entityId: r.id, action: decision === 'approve' ? 'approve' : 'refuse',
    after: { job_id: r.job_id, status: r.status }, reason: r.decision_note || null });
  if (decision === 'approve') {
    audit.record({ userId: req.user.id, entity: 'job_card', entityId: r.job_id, action: 'transition',
      before: { status: out.before.status }, after: { status: 'IN_PROGRESS' }, reason: `Reopen request #${r.id}: ${r.reason}` });
    emitter.emit('job_updated', { job_id: r.job_id, action: 'transition', status: 'IN_PROGRESS' });
    emitter.emit('dashboard_refresh', { reason: 'job_transition', status: 'IN_PROGRESS' });
  }
  res.json({ request: r, job: loadJob(r.job_id) });
}));

// Is this vehicle free to take a new job card? Lets the UI warn before the form is
// filled in rather than failing on save.
router.get(
  '/open-for/:assetId',
  asyncHandler((req, res) => {
    const blocking = jobstate.openJobFor(toInt(req.params.assetId));
    res.json({ blocked: !!blocking, blocking_job: blocking || null });
  })
);

// ---- System Admin: reassign & interchange daily work / materials ----------

router.get(
  '/admin/candidates',
  requireAuth,
  asyncHandler((req, res) => {
    adminInterchange.assertAdmin(req.user);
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
    const rows = all(
      `SELECT j.id, j.job_no, j.type, j.status, j.description, j.asset_id, j.workshop_id,
              j.requested_at, j.completed_at, j.closed_at, j.total_cost, j.legacy_ref,
              a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
              w.code AS workshop_code, w.name AS workshop_name, p.name AS project_name
         FROM job_cards j
         LEFT JOIN assets a ON a.id = j.asset_id
         LEFT JOIN workshops w ON w.id = j.workshop_id
         LEFT JOIN projects p ON p.id = j.project_id
        ${where}
        ORDER BY (CASE WHEN ? IS NOT NULL AND j.asset_id = ? THEN 0 ELSE 1 END) ASC,
                 (CASE WHEN COALESCE(j.legacy_ref, '') = 'general-workshop' THEN 1 ELSE 0 END) ASC,
                 ${JOB_NO_ORDER}
        LIMIT ?`,
      ...params, assetId, assetId, limit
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
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    job.read_only = scope.isReadOnly(req.user, job.workshop_id);

    const approvals = all('SELECT * FROM job_approvals WHERE job_id = ? ORDER BY id', id);
    const dailyWork = all('SELECT * FROM job_daily_work WHERE job_id = ? ORDER BY work_date, id', id);
    const parts = all('SELECT * FROM job_parts WHERE job_id = ? ORDER BY id', id);
    // MRN request lines behind this job (requested, on order, or received), linked by
    // job_id, job_parts attachment, or unlinked vehicle date window [job start - 7d ... job close + 7d].
    const mrnItems = all(
      `SELECT m.id AS mrn_id, m.mrn_no, m.req_date, m.approval_status,
              ml.id AS mrn_line_id, ml.description, ml.category, ml.qty, ml.qty_received,
              ml.buying_priority, ml.priority_note, ml.priority_updated_at, ml.priority_updated_by,
              ml.purchase_source, ml.purchased_at,
              g.id AS grn_id, g.grn_no, g.delivery_date, g.unit_price,
              ROUND((COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0) - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id WHERE ir.grn_id = g.id), 0)), 2) AS qty_issued,
              ROUND(MAX(0, COALESCE(g.qty, ml.qty_received, 0) - (COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0) - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id WHERE ir.grn_id = g.id), 0))), 2) AS remaining_in_store,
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
               AND date(m.req_date) BETWEEN date(j.requested_at, '-7 days')
                                        AND date(COALESCE(j.closed_at, j.completed_at, date('now')), '+7 days'))
        ORDER BY m.id DESC, ml.id`,
      id
    );
    const labour = all('SELECT * FROM job_labour WHERE job_id = ? ORDER BY id', id);
    const oilIssues = all(
      `SELECT sl.*, pr.name AS product_name, pr.unit FROM stock_ledger sl
         JOIN products pr ON pr.id = sl.product_id
        WHERE sl.job_id = ? AND sl.kind = 'issue' ORDER BY sl.id`,
      id
    );
    const generalIssues = all(
      `SELECT g.*, si.name AS item_name FROM general_item_txns g
         JOIN store_items si ON si.id = g.store_item_id
        WHERE g.job_id = ? AND g.txn_type = 'issue' ORDER BY g.id`,
      id
    );
    const cost = costing.reconciledCost(id);
    const readiness = costing.closureReadiness(id);
    const snapshot = get('SELECT * FROM job_costs WHERE job_id = ? ORDER BY id DESC LIMIT 1', id);
    const unissued_shelf_parts = mrnItems.filter((m) => m.grn_id && m.remaining_in_store > 0.001);

    let hydraulicWork = null;
    try {
      const config = require('../config');
      if (config.hydraulicEnabled) {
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
      field: require('../lib/field').view(get('SELECT * FROM job_cards WHERE id = ?', id)),
      // Stage 7: the workshops this card was sent between, and why.
      handovers: require('../lib/operations').jobHandovers(id),
      // Job cards plan, Part 2: attended or not, and why not (the reasons given, newest first).
      attended: require('../lib/jobs_flow').attendanceOf(req.user, id),
      approvals,
      dailyWork,
      parts,
      mrnItems,
      unissued_shelf_parts,
      outsourcingRequests: all(`SELECT r.*, v.name AS vendor_name, u.full_name AS assigned_engineer_name, cr.full_name AS created_by_name, cl.invoice_no AS posted_invoice_no, cl.amount AS posted_invoice_amount FROM outsourcing_requests r LEFT JOIN outsourcing_vendors v ON v.id = r.vendor_id LEFT JOIN users u ON u.id = r.assigned_engineer_id LEFT JOIN users cr ON cr.id = r.created_by LEFT JOIN outsourcing_cost_links cl ON cl.request_id = r.id WHERE r.repair_job_id = ? ORDER BY r.id DESC`, id),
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
      partialCloseEnabled: jobstate.partialCloseEnabled(),
      reopenRequests: closeLib.requestsFor(id),
      continues: job.continues_job_id ? get('SELECT id, job_no, status FROM job_cards WHERE id = ?', job.continues_job_id) : null,
      continuedAs: all('SELECT id, job_no, status FROM job_cards WHERE continues_job_id = ? ORDER BY id', id),
      workRecorded: closeLib.workRecorded(job),
      // Approval limit for closing it fully: does this person's limit cover the job's cost?
      closeLimit: job.status !== 'CLOSED' && hasCap(req.user, 'jobs.close', 'jobs.close_on_date')
        ? approvalLimits.check(req.user, 'job_close', cost.total_cost) : null,
      reopens: all(
        `SELECT r.*, u.username AS reopened_by_name FROM job_reopens r
           LEFT JOIN users u ON u.id = r.reopened_by
          WHERE r.job_id = ? ORDER BY r.id DESC`, id),
      inspections: jobInspections.getJobInspectionData(id, {
        job,
        readOnly: job.read_only || (!isAdmin(req.user) && !hasCap(req.user, ...INSPECTION_WRITE_CAPS)),
      }),
    });
  })
);

// ---- state transitions ----------------------------------------------------

router.post(
  '/:id/transition',
  requireAuth,
  transitionValidation,
  chainPipeline.idempotencyGuard('job_transition'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const target = req.body.to;
    const reason = req.body.reason || null;

    if (target === jobstate.PARTIAL) {
      return res.status(400).json({ error: 'Use "Partly close" — it asks for a note and can open the vehicle\'s new job.' });
    }
    const check = jobstate.checkTransition(job.status, target, req.user);
    if (!check.ok) return res.status(400).json({ error: check.error });

    if (jobstate.isReopen(job.status, target)) {
      // With partial close switched on, a reopen is ASKED FOR and approved by somebody else.
      if (jobstate.partialCloseEnabled()) {
        return res.status(409).json({ error: 'Reopening now goes through a request: press "Request reopen", and another manager approves it.', use_request: true });
      }
      // Reopening a closed card is still "opening a job" for that vehicle.
      const blocked = closeLib.reopenBlocker(job);
      if (blocked) return res.status(blocked.status).json({ error: blocked.error, blocking_job: blocked.blocking_job });
      // A reopen rewrites cost history, so it must say why. Every other transition is
      // self-explanatory from the state pair; this one is not.
      if (!String(reason || '').trim()) {
        return res.status(400).json({ error: 'A reason is required to reopen a closed job' });
      }
      tx(() => closeLib.applyReopen(job, { userId: req.user.id, reason }));
      audit.record({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'transition', before: { status: job.status }, after: { status: target }, reason });
      emitter.emit('job_updated', { job_id: id, action: 'transition', status: target });
      emitter.emit('dashboard_refresh', { reason: 'job_transition', status: target });
      return res.json({ ...loadJob(id), nextStates: jobstate.nextStates(target) });
    }

    // Closure gate. A card that was already closed once cleared this gate (or was closed by
    // import / close-on-date, which never enforced it) — re-blocking it would strand every
    // reopened legacy job in IN_PROGRESS forever, so the gate applies to first closures only.
    // With partial close switched on nothing is stranded (an unfinished card can be partly
    // closed), so the gate applies to every live card; only reopened imported history is excused.
    if (target === 'CLOSED') {
      const fail = closeLib.closeGate(job);
      if (fail) return res.status(409).json(fail);
      // Approval limit: a job that costs more than this person may sign off is closed by someone
      // with a higher limit.
      const within = approvalLimits.check(req.user, 'job_close', approvalLimits.jobValue(id));
      if (!within.ok) return res.status(403).json(approvalLimits.refusal(within, 'This job costs'));
    }

    let actingFor = null;
    let signedName = null;
    const actorUser = get('SELECT full_name, username FROM users WHERE id = ?', req.user.id);

    if (check.def.action === 'transport_approve') {
      actingFor = standIn.resolveActingFor(req.user, 'jobs.approve_transport', req.body.stand_in_for);
      signedName = standIn.formatSignerName(actorUser, actingFor);
    } else if (check.def.action === 'ops_approve') {
      actingFor = standIn.resolveActingFor(req.user, 'jobs.approve_operations', req.body.stand_in_for);
      signedName = standIn.formatSignerName(actorUser, actingFor);
      const transRow = get(`SELECT approver_id FROM job_approvals WHERE job_id = ? AND role = 'transport_manager' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, id);
      if (transRow && (transRow.approver_id === req.user.id || (actingFor && transRow.approver_id === actingFor.id)) && !isAdmin(req.user)) {
        return res.status(403).json({ error: 'Segregation of duties violation: Operational approval cannot be given by the same person who gave Transport approval.' });
      }
    } else if (check.def.action === 'reject' || check.def.action === 'return') {
      const cap = hasCap(req.user, 'jobs.approve_operations') ? 'jobs.approve_operations' : 'jobs.approve_transport';
      actingFor = standIn.resolveActingFor(req.user, cap, req.body.stand_in_for);
      signedName = standIn.formatSignerName(actorUser, actingFor);
    }

    tx(() => {
      const now = "datetime('now')";
      const sets = ["status = ?", "updated_at = " + now];
      const params = [target];

      switch (check.def.action) {
        case 'transport_approve':
          sets.push('approved_transport_at = ' + now);
          run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, 'transport_manager', ?, ?, 'approved', ?)`, id, req.user.id, signedName, reason);
          break;
        case 'ops_approve':
          sets.push('approved_ops_at = ' + now);
          run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, 'operational_manager', ?, ?, 'approved', ?)`, id, req.user.id, signedName, reason);
          break;
        case 'reject':
        case 'return': {
          const role = hasCap(req.user, 'jobs.approve_operations') ? 'operational_manager' : 'transport_manager';
          run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, ?, ?, ?, 'rejected', ?)`, id, role, req.user.id, signedName, reason);
          break;
        }
        case 'assign':
          break;
        case 'start_or_reopen':
          // (A reopen is handled above, by closeLib.applyReopen.)
          if (!job.started_at) sets.push('started_at = ' + now);
          run(`UPDATE assets SET status='under_repair' WHERE id = ? AND status <> 'decommissioned'`, job.asset_id);
          break;
        case 'mark_complete':
          // A card that was reopened goes back to the month it was first closed in, so a cost
          // report already issued for that month does not change behind the owner's back.
          if (job.original_completed_at) { sets.push('completed_at = ?'); params.push(job.original_completed_at); }
          else sets.push('completed_at = ' + now);
          break;
        case 'close':
          sets.push('closed_at = ' + now);
          run(`UPDATE job_reopens SET reclosed_at = datetime('now') WHERE job_id = ? AND reclosed_at IS NULL`, id);
          break;
        default:
          break;
      }

      const updated = run(`UPDATE job_cards SET ${sets.join(', ')} WHERE id = ? AND status = ?`, ...params, id, job.status);
      if (updated.changes !== 1) {
        const err = new Error('Job is already closed or its state changed; reload and try again.');
        err.status = 409;
        throw err;
      }

      if (target === 'CLOSED') {
        costing.snapshotJobCost(id);
        run(`UPDATE assets SET status='active' WHERE id = ? AND status='under_repair'`, job.asset_id);
      }
    });

    audit.record({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'transition', before: { status: job.status }, after: { status: target }, reason });
    emitter.emit('job_updated', { job_id: id, action: 'transition', status: target });
    emitter.emit('dashboard_refresh', { reason: 'job_transition', status: target });
    res.json({ ...loadJob(id), nextStates: jobstate.nextStates(target) });
  })
);

// Bulk transition multiple job cards (for triage & batch approval trays)
router.post(
  '/bulk-transition',
  requireAuth,
  asyncHandler((req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(toInt).filter(Boolean) : [];
    const target = req.body.to;
    const reason = req.body.reason ? String(req.body.reason).trim() : null;

    if (!ids.length) return res.status(400).json({ error: 'ids array required' });
    if (!jobstate.isValidState(target)) return res.status(400).json({ error: `Invalid target state: ${target}` });

    const succeeded = [];
    const failed = [];

    tx(() => {
      for (const id of ids) {
        const job = loadJob(id);
        if (!job) {
          failed.push({ id, error: 'Job not found' });
          continue;
        }
        const notMine = scope.jobRefusal(req.user, id);
        if (notMine) {
          failed.push({ id, job_no: job.job_no, error: notMine.error });
          continue;
        }

        if (target === jobstate.PARTIAL) {
          failed.push({ id, job_no: job.job_no, error: 'Partly close each card on its own (it asks for a note)' });
          continue;
        }
        const check = jobstate.checkTransition(job.status, target, req.user);
        if (!check.ok) {
          failed.push({ id, job_no: job.job_no, error: check.error });
          continue;
        }

        const isReopen = jobstate.isReopen(job.status, target);
        if (isReopen) {
          if (jobstate.partialCloseEnabled()) {
            failed.push({ id, job_no: job.job_no, error: 'Reopening goes through a request' });
            continue;
          }
          const blocked = closeLib.reopenBlocker(job);
          if (blocked) {
            failed.push({ id, job_no: job.job_no, error: blocked.error });
            continue;
          }
          if (!reason) {
            failed.push({ id, job_no: job.job_no, error: 'Reason required to reopen' });
            continue;
          }
        }

        if (target === 'CLOSED') {
          const fail = closeLib.closeGate(job);
          if (fail) {
            failed.push({ id, job_no: job.job_no, error: jobstate.partialCloseEnabled() ? fail.error : 'Not fully priced or has unissued store shelf parts', missing: fail.missing });
            continue;
          }
          const within = approvalLimits.check(req.user, 'job_close', approvalLimits.jobValue(id));
          if (!within.ok) {
            failed.push({ id, job_no: job.job_no, error: approvalLimits.refusalText(within, 'This job costs'), over_limit: true });
            continue;
          }
        }

        let actingFor = null;
        let signedName = null;
        const actorUser = get('SELECT full_name, username FROM users WHERE id = ?', req.user.id);

        if (check.def.action === 'transport_approve') {
          actingFor = standIn.resolveActingFor(req.user, 'jobs.approve_transport', req.body.stand_in_for);
          signedName = standIn.formatSignerName(actorUser, actingFor);
        } else if (check.def.action === 'ops_approve') {
          actingFor = standIn.resolveActingFor(req.user, 'jobs.approve_operations', req.body.stand_in_for);
          signedName = standIn.formatSignerName(actorUser, actingFor);
          const transRow = get(`SELECT approver_id FROM job_approvals WHERE job_id = ? AND role = 'transport_manager' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, id);
          if (transRow && (transRow.approver_id === req.user.id || (actingFor && transRow.approver_id === actingFor.id)) && !isAdmin(req.user)) {
            failed.push({ id, job_no: job.job_no, error: 'Segregation of duties violation: Operational approval cannot be given by the same person who gave Transport approval.' });
            continue;
          }
        } else if (check.def.action === 'reject' || check.def.action === 'return') {
          const cap = hasCap(req.user, 'jobs.approve_operations') ? 'jobs.approve_operations' : 'jobs.approve_transport';
          actingFor = standIn.resolveActingFor(req.user, cap, req.body.stand_in_for);
          signedName = standIn.formatSignerName(actorUser, actingFor);
        }

        const now = "datetime('now')";
        const sets = ["status = ?", "updated_at = " + now];
        const params = [target];

        switch (check.def.action) {
          case 'transport_approve':
            sets.push('approved_transport_at = ' + now);
            run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, 'transport_manager', ?, ?, 'approved', ?)`, id, req.user.id, signedName, reason);
            break;
          case 'ops_approve':
            sets.push('approved_ops_at = ' + now);
            run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, 'operational_manager', ?, ?, 'approved', ?)`, id, req.user.id, signedName, reason);
            break;
          case 'reject':
          case 'return': {
            const role = hasCap(req.user, 'jobs.approve_operations') ? 'operational_manager' : 'transport_manager';
            run(`INSERT INTO job_approvals (job_id, role, approver_id, signed_name, decision, reason) VALUES (?, ?, ?, ?, 'rejected', ?)`, id, role, req.user.id, signedName, reason);
            break;
          }
          case 'assign':
            break;
          case 'start_or_reopen':
            if (isReopen) {
              closeLib.applyReopen(job, { userId: req.user.id, reason });
              break;
            }
            if (!job.started_at) sets.push('started_at = ' + now);
            run(`UPDATE assets SET status='under_repair' WHERE id = ? AND status <> 'decommissioned'`, job.asset_id);
            break;
          case 'mark_complete':
            if (job.original_completed_at) { sets.push('completed_at = ?'); params.push(job.original_completed_at); }
            else sets.push('completed_at = ' + now);
            break;
          case 'close':
            sets.push('closed_at = ' + now);
            run(`UPDATE job_reopens SET reclosed_at = datetime('now') WHERE job_id = ? AND reclosed_at IS NULL`, id);
            break;
        }

        params.push(id);
        run(`UPDATE job_cards SET ${sets.join(', ')} WHERE id = ?`, ...params);

        if (target === 'CLOSED') {
          costing.snapshotJobCost(id);
          run(`UPDATE assets SET status='active' WHERE id = ? AND status='under_repair'`, job.asset_id);
        }

        audit.record({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'bulk_transition', before: { status: job.status }, after: { status: target }, reason });
        emitter.emit('job_updated', { job_id: id, action: 'transition', status: target });
        succeeded.push({ id, job_no: job.job_no, prev_status: job.status, new_status: target });
      }
    });

    if (succeeded.length) {
      emitter.emit('dashboard_refresh', { reason: 'bulk_transition', count: succeeded.length });
    }

    res.json({
      ok: true,
      succeeded,
      failed,
      total: ids.length,
      success_count: succeeded.length,
      fail_count: failed.length
    });
  })
);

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
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status === 'CLOSED') return res.status(409).json({ error: 'Job is already closed (' + String(job.completed_at || '').slice(0, 10) + ')' });
    if (job.status === jobstate.PARTIAL) return res.status(409).json({ error: 'This job is partly closed — use "Close fully" once everything is priced.' });

    const date = String(req.body.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
      return res.status(400).json({ error: 'A valid close date (YYYY-MM-DD) is required' });
    }
    if (date > new Date().toISOString().slice(0, 10)) {
      return res.status(400).json({ error: 'Close date cannot be in the future' });
    }
    const reason = req.body.reason || null;

    const readiness = costing.closureReadiness(id);
    // W-D12: with partial close switched on, a live card that is not ready becomes PARTLY closed
    // on that date — a backdated FULL close needs the full check like any other. Imported history
    // closes as before.
    if (jobstate.partialCloseEnabled() && !job.is_historical && !readiness.ready) {
      const out = closeLib.partialClose(job, { user: req.user, note: reason, date,
        fromStatuses: jobstate.STATES.filter((st) => !jobstate.isFinal(st) && st !== jobstate.PARTIAL) });
      audit.record({
        userId: req.user.id, entity: 'job_card', entityId: id, action: 'partial_close_on_date',
        before: { status: job.status, completed_at: job.completed_at },
        after: { status: jobstate.PARTIAL, completed_at: date, partial_closed_at: date }, reason,
      });
      emitter.emit('job_updated', { job_id: id, action: 'partial_close', status: jobstate.PARTIAL });
      emitter.emit('dashboard_refresh', { reason: 'job_transition', status: jobstate.PARTIAL });
      const n = out.missing.length;
      return res.json({
        ...loadJob(id), nextStates: jobstate.nextStates(jobstate.PARTIAL), partly_closed: true,
        warning: `Partly closed on ${date} — ${n} thing${n === 1 ? '' : 's'} still missing. Close it fully once they are done.`,
        missing: out.missing,
      });
    }
    // A full close, so the approval limit applies as for any other.
    const within = approvalLimits.check(req.user, 'job_close', approvalLimits.jobValue(id));
    if (!within.ok) return res.status(403).json(approvalLimits.refusal(within, 'This job costs'));
    tx(() => {
      // The chosen date is explicit user intent, so it wins over the original-month anchor —
      // but the anchor is dropped at the same time, or a later re-close would silently pull
      // the card back to a month the user has just overridden.
      run(
        `UPDATE job_cards SET status = 'CLOSED', completed_at = ?, closed_at = ?,
                original_completed_at = NULL, updated_at = datetime('now') WHERE id = ?`,
        date, date, id
      );
      run(`UPDATE job_reopens SET reclosed_at = datetime('now') WHERE job_id = ? AND reclosed_at IS NULL`, id);
      costing.snapshotJobCost(id);
      run(`UPDATE assets SET status='active' WHERE id = ? AND status='under_repair'`, job.asset_id);
    });

    audit.record({
      userId: req.user.id, entity: 'job_card', entityId: id, action: 'close_on_date',
      before: { status: job.status, completed_at: job.completed_at },
      after: { status: 'CLOSED', completed_at: date }, reason,
    });
    emitter.emit('job_updated', { job_id: id, action: 'close_on_date', status: 'CLOSED' });
    emitter.emit('dashboard_refresh', { reason: 'job_transition', status: 'CLOSED' });
    res.json({
      ...loadJob(id),
      nextStates: jobstate.nextStates('CLOSED'),
      warning: readiness.ready ? null : `Closed with ${readiness.missing.length} unpriced line(s) — price them and totals will refresh.`,
      missing: readiness.ready ? [] : readiness.missing,
    });
  })
);

// ---- partial close and reopen requests (src/lib/job_close.js) --------------

// Partly close: the work is done and the vehicle has left, but prices or records are missing.
// Optionally opens the vehicle's new card at the same time, pointing back to this one.
router.post(
  '/:id/partial-close',
  requireAuth,
  requireCap('jobs.partial_close'),
  mustOwn,
  asyncHandler((req, res) => {
    if (!jobstate.partialCloseEnabled()) return res.status(409).json({ error: 'Partial close is switched off' });
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const b = req.body || {};
    let out;
    try {
      out = closeLib.partialClose(job, { user: req.user, note: b.note, openNew: !!b.open_new,
        newJob: { description: b.new_description, type: b.new_type } });
    } catch (e) {
      if (e.status && e.extra && e.extra.blocking_job) return res.status(e.status).json({ error: e.message, blocking_job: e.extra.blocking_job });
      throw e;
    }
    audit.record({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'partial_close',
      before: { status: job.status, completed_at: job.completed_at },
      after: { status: jobstate.PARTIAL, completed_at: out.job.completed_at, missing: out.missing.length, new_job_id: out.newJobId },
      reason: out.job.partial_note || null });
    let newJob = null;
    if (out.newJobId) {
      newJob = loadJob(out.newJobId);
      audit.record({ userId: req.user.id, entity: 'job_card', entityId: out.newJobId, action: 'create',
        after: { job_no: newJob.job_no, continues_job_id: id } });
    }
    emitter.emit('job_updated', { job_id: id, action: 'partial_close', status: jobstate.PARTIAL });
    emitter.emit('dashboard_refresh', { reason: 'job_transition', status: jobstate.PARTIAL });
    res.json({ ...loadJob(id), nextStates: jobstate.nextStates(jobstate.PARTIAL), missing: out.missing, new_job: newJob });
  })
);

// Ask for a partly closed or closed card to be reopened. Someone else holding jobs.reopen decides.
router.post(
  '/:id/reopen-request',
  requireAuth,
  requireCap('jobs.reopen_request'),
  mustOwn,
  asyncHandler((req, res) => {
    if (!jobstate.partialCloseEnabled()) return res.status(409).json({ error: 'Reopen requests are switched off — a manager reopens the job directly.' });
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const r = closeLib.requestReopen(job, { userId: req.user.id, reason: (req.body || {}).reason });
    audit.record({ userId: req.user.id, entity: 'job_reopen_request', entityId: r.id, action: 'create',
      after: { job_id: id, job_no: job.job_no, job_status: job.status }, reason: r.reason });
    emitter.emit('dashboard_refresh', { reason: 'reopen_request' });
    res.status(201).json(r);
  })
);

// ---- daily work -----------------------------------------------------------

router.post(
  '/:id/daily-work',
  requireAuth,
  requireCap('jobs.dailywork'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const b = req.body;
    const workDate = b.work_date || new Date().toISOString().slice(0, 10);
    // The date matters on a partly closed card: work up to the partial-close day only.
    { const g = jobstate.checkAdd(job, 'daily_work', { user: req.user, dates: [workDate] }); if (!g.ok) return res.status(g.status).json(g.body); }
    const isExternal = b.is_external ? 1 : 0;
    // A signed-off day is locked (attendance, src/lib/attendance.js).
    { const g = attendance.checkDaysOpen([workDate], job.workshop_id); if (!g.ok) return res.status(g.status).json(g.body); }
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
        const r = mechanics.resolveMechanic(n, { source: 'job_card' });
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

    const created = tx(() => {
      const ids = [];
      for (const mech of insertRows) {
        const info = run(
          `INSERT INTO job_daily_work (job_id, work_date, mechanic, description, hours, is_external, external_value, asset_id, travel)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, workDate, mech, b.description || null, perRowHours, isExternal, isExternal ? toNum(b.external_value, 0) : 0, lineAsset,
          b.travel && !isExternal ? 1 : 0   // Stage 6: travel to a field job — costed like any hour, shown apart
        );
        ids.push(info.lastInsertRowid);
      }
      return ids;
    });
    costing.refreshJobTotals(id);
    audit.record({ userId: req.user.id, entity: 'job_daily_work', entityId: created[0], action: 'create', after: { rows: created.length } });
    res.status(201).json(created.map((cid) => get('SELECT * FROM job_daily_work WHERE id = ?', cid)));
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
function settleAfterDetach(job, catchAllId) {
  // The months are read BEFORE the row moves, deliberately. vehicleMonthsForJob derives them from
  // the job's remaining rows, so a month whose only entry was the one being removed would no longer
  // be listed — and its bucket would keep the cost for ever, with nothing pointing at it.
  const months = costing.vehicleMonthsForJob(job.id, job.asset_id);
  return () => {
    costing.refreshJobTotals(job.id);
    if (catchAllId) costing.refreshJobTotals(catchAllId);
    for (const b of months) costing.recalcVehicleMonth(b.assetId, b.year, b.month);
  };
}

router.delete(
  '/:id/daily-work/:lineId',
  requireAuth,
  requireCap('jobs.dailywork'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const lineId = toInt(req.params.lineId);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const row = get('SELECT * FROM job_daily_work WHERE id = ? AND job_id = ?', lineId, id);
    { const g = jobstate.checkAdd(job, 'daily_work', { user: req.user, dates: row ? [row.work_date] : [] }); if (!g.ok) return res.status(g.status).json(g.body); }
    if (!row) return res.status(404).json({ error: 'Entry not found on this job' });
    { const g = attendance.checkDaysOpen([row.work_date], job.workshop_id); if (!g.ok) return res.status(g.status).json(g.body); }

    // ensure, not read: on a database that has never had a general entry the card does not exist,
    // and a 0 here would turn "send it back" into "destroy it".
    const gid = workshops.isGeneralCard(job) ? id : workshops.generalCardId(job.workshop_id, { create: true });
    // On the catch-all there is nowhere further to send it, so removing means removing.
    const unlink = gid !== id;
    const settle = settleAfterDetach(job, unlink ? gid : null);

    if (unlink) run('UPDATE job_daily_work SET job_id = ? WHERE id = ?', gid, lineId);
    else run('DELETE FROM job_daily_work WHERE id = ?', lineId);
    settle();

    audit.record({ userId: req.user.id, entity: 'job_daily_work', entityId: lineId,
      action: unlink ? 'unlink' : 'delete', before: { job_id: id }, after: unlink ? { job_id: gid } : null });
    res.json({ ok: true, unlinked: !!unlink,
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
function poolWorkshop(req) {
  const jobId = toInt(req.query.job_id);
  const j = jobId ? get('SELECT workshop_id FROM job_cards WHERE id = ?', jobId) : null;
  if (j && !scope.jobRefusal(req.user, jobId)) return j.workshop_id;
  return scope.onlyWorkshop(req.user) || workshops.homeOf(req.user);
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
router.get('/unassigned/daily-work', requireAuth, asyncHandler((req, res) => {
  const gid = workshops.generalCardId(poolWorkshop(req));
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
    const norm = aliases.normalize(raw);
    if (norm.length >= 2) {
      const normLike = '%' + esc(norm) + '%';
      // Punctuation stripped from BOTH sides, so it does not matter how either was typed.
      ors.push(`REPLACE(REPLACE(REPLACE(UPPER(d.description), '-', ''), ' ', ''), '/', '') LIKE ? ESCAPE '\\'`);
      ors.push(`a.code_norm LIKE ? ESCAPE '\\'`);
      params.push(normLike, normLike);
    }
    clauses.push('(' + ors.join(' OR ') + ')');
  }
  if (req.query.from) { clauses.push('date(d.work_date) >= date(?)'); params.push(String(req.query.from)); }
  if (req.query.to) { clauses.push('date(d.work_date) <= date(?)'); params.push(String(req.query.to)); }

  // This job's own machine first, then newest — the same ordering the parts picker uses, and for
  // the same reason: the line you are looking for is nearly always about the vehicle in front of
  // you. Ordered in SQL so the LIMIT cannot truncate the rows the sort was meant to surface.
  const ownFirst = assetId ? '(d.asset_id IS NOT NULL AND d.asset_id = ?) DESC,' : '';
  const orderParams = assetId ? [assetId] : [];

  res.json(all(
    `SELECT d.id, d.work_date, d.mechanic, d.description, d.hours, d.is_external, d.external_value,
            d.asset_id, a.code AS asset_code, a.registration AS asset_reg
       FROM job_daily_work d
       LEFT JOIN assets a ON a.id = d.asset_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY ${ownFirst} date(d.work_date) DESC, d.id DESC
      LIMIT ${toInt(req.query.limit, 200)}`, ...params, ...orderParams));
}));

router.get('/unassigned/parts', requireAuth, asyncHandler((req, res) => {
  const gid = workshops.generalCardId(poolWorkshop(req));
  const assetId = toInt(req.query.asset_id);
  const q = req.query.q && String(req.query.q).trim()
    ? '%' + String(req.query.q).trim().replace(/[\\%_]/g, (c) => '\\' + c) + '%' : null;
  const limit = toInt(req.query.limit, 200);

  // Goods received against a request with no job, and never booked to one.
  const recParams = [];
  let recWhere = `m.job_id IS NULL AND NOT EXISTS (SELECT 1 FROM job_parts jp WHERE jp.mrn_line_id = ml.id)`;
  // Step 2c: your own workshops' receipts (a receipt is its request's workshop's, else its store's).
  recWhere += scope.wsSql('COALESCE(m.workshop_id, g.store_id)', scope.reach(req.user));
  if (q) { recWhere += ` AND (COALESCE(g.description, ml.description) LIKE ? ESCAPE '\\' OR m.mrn_no LIKE ? ESCAPE '\\' OR g.grn_no LIKE ? ESCAPE '\\')`; recParams.push(q, q, q); }
  const receipts = all(
    `SELECT 'receipt' AS kind, g.id AS id, g.grn_no, m.mrn_no, m.asset_id,
            a.code AS asset_code, a.registration AS asset_reg,
            COALESCE(g.description, ml.description) AS description,
            g.qty, g.unit_price, ROUND(g.qty * COALESCE(g.unit_price, 0), 2) AS value,
            date(NULLIF(g.delivery_date, '')) AS on_date, ml.category, ml.id AS mrn_line_id
       FROM grn g
       JOIN mrn_lines ml ON ml.id = g.mrn_line_id
       JOIN mrn m        ON m.id  = ml.mrn_id
       LEFT JOIN assets a ON a.id = m.asset_id
      WHERE ${recWhere}
      ORDER BY (m.asset_id IS NOT NULL AND m.asset_id = ?) DESC, date(NULLIF(g.delivery_date,'')) DESC, g.id DESC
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
    parts = all(
      `SELECT 'part' AS kind, p.id AS id,
              COALESCE(g.grn_no, g2.grn_no) AS grn_no,
              COALESCE(i.mrn_no, m.mrn_no) AS mrn_no,
              i.min_no,
              COALESCE(i.asset_id, m.asset_id) AS asset_id,
              a.code AS asset_code, a.registration AS asset_reg,
              p.description, p.qty, p.unit_price,
              ROUND(p.qty * COALESCE(p.unit_price, 0), 2) AS value,
              COALESCE(date(NULLIF(i.issue_date, '')), date(p.created_at)) AS on_date,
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
function settleAfterMove(fromJobId, toJobId, toAssetId) {
  if (fromJobId && fromJobId !== toJobId) costing.refreshJobTotals(fromJobId);
  costing.refreshJobTotals(toJobId);
  // Cost that was on nobody's vehicle is now on this one, so its months have to be redrawn.
  for (const b of costing.vehicleMonthsForJob(toJobId, toAssetId)) {
    costing.recalcVehicleMonth(b.assetId, b.year, b.month);
  }
}

router.post('/:id/daily-work/attach', requireAuth, requireCap('jobs.dailywork'), mustOwn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const job = get('SELECT * FROM job_cards WHERE id = ?', id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  { const g = jobstate.checkAdd(job, 'attach', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
  const gid = workshops.generalCardId(job.workshop_id);
  const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(toInt).filter(Boolean);
  if (!ids.length) return res.status(400).json({ error: 'Pick at least one entry' });

  // Only rows still sitting on the catch-all may be pulled across. Anything already on a real
  // job is somebody's costed work, and moving it from here would be a silent re-allocation.
  const rows = all(`SELECT * FROM job_daily_work WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
  const notFree = rows.filter((r) => r.job_id !== gid);
  if (rows.length !== ids.length || notFree.length) {
    return res.status(409).json({ error: 'Some of those entries are already on a job card — reload and try again' });
  }
  // Moving a line off the pool changes a signed-off day's daily work too.
  { const g = attendance.checkDaysOpen(rows.map((r) => r.work_date), job.workshop_id); if (!g.ok) return res.status(g.status).json(g.body); }
  // Claiming a line for a card also settles which machine it was on — but only when the line does
  // not already say. A line that names a DIFFERENT vehicle from the card is somebody's record, and
  // overwriting it would erase the one signal that the wrong row is being attached.
  tx(() => {
    for (const r of rows) {
      if (r.asset_id == null && job.asset_id) {
        run('UPDATE job_daily_work SET job_id = ?, asset_id = ? WHERE id = ?', id, job.asset_id, r.id);
      } else {
        run('UPDATE job_daily_work SET job_id = ? WHERE id = ?', id, r.id);
      }
    }
  });
  settleAfterMove(gid, id, job.asset_id);
  audit.record({ userId: req.user.id, entity: 'job_daily_work', entityId: id, action: 'attach',
    before: { job_id: gid }, after: { job_id: id, rows: rows.length } });
  res.json({ attached: rows.length, hours: rows.reduce((s, r) => s + (Number(r.hours) || 0), 0) });
}));

router.post('/:id/parts/attach', requireAuth, requireCap('jobs.parts'), mustOwn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const job = get('SELECT * FROM job_cards WHERE id = ?', id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  { const g = jobstate.checkAdd(job, 'attach', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
  const gid = workshops.generalCardId(job.workshop_id);
  const grnIds = (Array.isArray(req.body.receipts) ? req.body.receipts : []).map(toInt).filter(Boolean);
  const partIds = (Array.isArray(req.body.parts) ? req.body.parts : []).map(toInt).filter(Boolean);
  if (!grnIds.length && !partIds.length) return res.status(400).json({ error: 'Pick at least one item' });

  const receipts = grnIds.length ? all(
    `SELECT g.id, g.qty, g.unit_price, COALESCE(g.description, ml.description) AS description, ml.id AS mrn_line_id
       FROM grn g JOIN mrn_lines ml ON ml.id = g.mrn_line_id JOIN mrn m ON m.id = ml.mrn_id
      WHERE g.id IN (${grnIds.map(() => '?').join(',')})
        AND m.job_id IS NULL AND NOT EXISTS (SELECT 1 FROM job_parts jp WHERE jp.mrn_line_id = ml.id)`, ...grnIds) : [];
  if (receipts.length !== grnIds.length) {
    return res.status(409).json({ error: 'Some of those receipts are already on a job card — reload and try again' });
  }
  const parts = partIds.length ? all(
    `SELECT * FROM job_parts WHERE id IN (${partIds.map(() => '?').join(',')}) AND job_id = ?`, ...partIds, gid) : [];
  if (parts.length !== partIds.length) {
    return res.status(409).json({ error: 'Some of those items are already on a job card — reload and try again' });
  }

  const attachCtx = { affectedJobs: new Set(), capturedJobs: new Set(), buckets: new Map(), workMonths: new Set() };
  tx(() => {
    for (const r of receipts) {
      // mrn_line_id is what keeps this receipt out of the unassigned list next time.
      run(`INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair, mrn_line_id)
           VALUES (?, 'grn', ?, ?, ?, ?, 0, ?)`,
      id, r.id, r.description, r.qty, r.unit_price, r.mrn_line_id);
    }
    for (const p of parts) {
      run('UPDATE job_parts SET job_id = ? WHERE id = ?', id, p.id);
      adminInterchange.syncAttachedIssuePart(p, job, gid, attachCtx);
    }
  });
  settleAfterMove(parts.length ? gid : null, id, job.asset_id);
  for (const b of attachCtx.buckets.values()) {
    costing.recalcVehicleMonth(b.assetId, b.year, b.month);
  }
  audit.record({ userId: req.user.id, entity: 'job_parts', entityId: id, action: 'attach',
    after: { receipts: receipts.length, moved: parts.length } });
  res.json({ attached: receipts.length + parts.length,
    value: [...receipts, ...parts].reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.unit_price) || 0), 0) });
}));

// ---- parts (bridge to Stores / Oil / external) ----------------------------

router.post(
  '/:id/parts',
  requireAuth,
  requireCap('jobs.parts'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    { const g = jobstate.checkAdd(job, 'part', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
    const b = req.body;
    require_(b, ['source_type', 'description']);
    const info = run(
      `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      b.source_type,
      toInt(b.source_id),
      b.description,
      toNum(b.qty, 1),
      b.unit_price === undefined || b.unit_price === null || b.unit_price === '' ? null : toNum(b.unit_price),
      b.is_external_repair ? 1 : 0
    );
    costing.refreshJobTotals(id);
    audit.record({ userId: req.user.id, entity: 'job_parts', entityId: info.lastInsertRowid, action: 'create' });
    res.status(201).json(get('SELECT * FROM job_parts WHERE id = ?', info.lastInsertRowid));
  })
);

router.patch(
  '/:id/parts/:partId',
  requireAuth,
  requireCap('jobs.parts'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const partId = toInt(req.params.partId);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    { const g = jobstate.checkAdd(job, 'price', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
    const b = req.body;
    if (b.unit_price !== undefined) run('UPDATE job_parts SET unit_price = ? WHERE id = ? AND job_id = ?', b.unit_price === '' || b.unit_price === null ? null : toNum(b.unit_price), partId, id);
    if (b.qty !== undefined) run('UPDATE job_parts SET qty = ? WHERE id = ? AND job_id = ?', toNum(b.qty, 1), partId, id);
    costing.refreshJobTotals(id);
    res.json(get('SELECT * FROM job_parts WHERE id = ?', partId));
  })
);

router.delete(
  '/:id/parts/:partId',
  requireAuth,
  requireCap('jobs.parts'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const partId = toInt(req.params.partId);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    { const g = jobstate.checkAdd(job, 'part', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
    const row = get('SELECT * FROM job_parts WHERE id = ? AND job_id = ?', partId, id);
    if (!row) return res.status(404).json({ error: 'Item not found on this job' });

    const gid = workshops.isGeneralCard(job) ? id : workshops.generalCardId(job.workshop_id, { create: true });
    const unlink = gid !== id;
    const settle = settleAfterDetach(job, unlink ? gid : null);

    // MOVED to the catch-all, not deleted — including receipt-sourced lines, which is the case
    // worth being careful about. Deleting one would drop its job_parts row, and a receipt with no
    // job_parts row carrying its mrn_line_id is how the pool decides something is unclaimed — so
    // it would come back as a *receipt* while the row that recorded the price and quantity was
    // gone. Moving it keeps one row, in one pool, with its figures intact. It also works when the
    // request DOES name a job (mrn.job_id set), where deleting would return it to nothing at all.
    if (unlink) run('UPDATE job_parts SET job_id = ? WHERE id = ?', gid, partId);
    else run('DELETE FROM job_parts WHERE id = ?', partId);
    settle();

    audit.record({ userId: req.user.id, entity: 'job_parts', entityId: partId,
      action: unlink ? 'unlink' : 'delete', before: { job_id: id }, after: unlink ? { job_id: gid } : null });
    res.json({ ok: true, unlinked: !!unlink,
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
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    { const g = jobstate.checkAdd(job, 'edit', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }

    const b = req.body || {};
    const sets = [];
    const params = [];
    const before = { asset_id: job.asset_id, description: job.description, type: job.type, workshop_id: job.workshop_id };
    const warnings = [];

    // -- workshop (who does the repair)
    let newWorkshopId;
    let handoverReason = null;
    if (b.workshop_id !== undefined && Number(b.workshop_id) !== job.workshop_id) {
      // A finished card stays with the workshop that did the work: its cost is already reported there.
      if (jobstate.isFinal(job.status)) return res.status(409).json({ error: 'A closed job card stays with the workshop that did the work.' });
      newWorkshopId = workshops.mustBeActive(b.workshop_id).id;
      // Stage 7: sending a card to another workshop needs a reason, kept with the card (S7-D6).
      handoverReason = require('../lib/operations').handoverReason(b);
      sets.push('workshop_id = ?'); params.push(newWorkshopId);
    }

    // -- description
    if (b.description !== undefined) {
      const d = String(b.description || '').trim();
      if (!d) return res.status(400).json({ error: 'Description cannot be empty' });
      sets.push('description = ?'); params.push(d);
    }

    // -- type
    let newType = null;
    if (b.type !== undefined && b.type !== job.type) {
      newType = String(b.type || '').trim();
      if (!JOB_TYPES.includes(newType)) return res.status(400).json({ error: `Type must be one of: ${JOB_TYPES.join(', ')}` });
      // A service job's labour is ONE flat charge, so the daily-work hours stop counting the
      // moment the type changes. Say how much is at stake and make the caller confirm.
      if (newType === 'service' && job.flat_labour == null) {
        const hoursCost = costing.computeJobCost(id).labour_cost;
        if (hoursCost > 0 && !b.confirm_type_change) {
          return res.status(409).json({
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
          const a = get('SELECT id FROM assets WHERE id = ?', newAssetId);
          if (!a) return res.status(400).json({ error: 'Unknown vehicle' });
          // Moving an OPEN card onto a vehicle is opening a job for that vehicle.
          if (jobstate.isOpen(job.status)) {
            const guard = jobstate.checkOneOpenJob(newAssetId, { excludeJobId: id });
            if (!guard.ok) {
              return res.status(409).json({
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

    if (!sets.length) return res.json({ ...loadJob(id), warnings });

    // Buckets the job's money sits in BEFORE the move — they have to be recomputed after it,
    // or the vehicle it left keeps costs it no longer has.
    const oldBuckets = newAssetId !== undefined ? costing.vehicleMonthsForJob(id, job.asset_id) : [];

    tx(() => {
      run(`UPDATE job_cards SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`, ...params, id);
      if (newWorkshopId !== undefined) require('../lib/operations').recordHandover(req.user, id, job.workshop_id, newWorkshopId, handoverReason);
      if (newAssetId !== undefined) {
        // The issues were raised against whatever vehicle the card named, so they follow it.
        run('UPDATE issues SET asset_id = ? WHERE job_id = ?', newAssetId, id);
        run('UPDATE stock_moves SET asset_id = ? WHERE job_id = ?', newAssetId, id);
      }
    });

    costing.refreshJobTotals(id);
    if (newAssetId !== undefined) {
      for (const b2 of oldBuckets) costing.recalcVehicleMonth(b2.assetId, b2.year, b2.month);
      for (const b2 of costing.vehicleMonthsForJob(id, newAssetId)) costing.recalcVehicleMonth(b2.assetId, b2.year, b2.month);
    }

    const after = { asset_id: newAssetId !== undefined ? newAssetId : job.asset_id, description: b.description, type: newType,
      workshop_id: newWorkshopId !== undefined ? newWorkshopId : job.workshop_id };
    audit.record({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'edit', before, after, reason: handoverReason || req.body.reason || null });
    emitter.emit('job_updated', { job_id: id, action: 'edit' });
    emitter.emit('dashboard_refresh', { reason: 'job_edit' });
    res.json({ ...loadJob(id), warnings });
  })
);

// ---- service flat labour --------------------------------------------------

router.patch(
  '/:id/flat-labour',
  requireAuth,
  requireCap('jobs.flat_labour'),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    { const g = jobstate.checkAdd(job, 'price', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
    if (job.type !== 'service') return res.status(400).json({ error: 'Flat labour applies to service jobs only' });
    const amount = req.body.flat_labour === '' || req.body.flat_labour == null ? null : toNum(req.body.flat_labour);
    run('UPDATE job_cards SET flat_labour = ? WHERE id = ?', amount, id);
    costing.refreshJobTotals(id);
    audit.record({ userId: req.user.id, entity: 'job_card', entityId: id, action: 'set_flat_labour', after: { flat_labour: amount } });
    res.json(loadJob(id));
  })
);

// ---- cost breakdown -------------------------------------------------------

router.get(
  '/:id/cost',
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = get('SELECT * FROM job_cards WHERE id = ?', id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json({ cost: costing.reconciledCost(id), readiness: costing.closureReadiness(id) });
  })
);

// ---- section-wise photo inspections (Before Work & After Work) ------------

router.get(
  '/:id/inspections',
  requireAuth,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const job = loadJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const readOnly = scope.isReadOnly(req.user, job.workshop_id)
      || (!isAdmin(req.user) && !hasCap(req.user, ...INSPECTION_WRITE_CAPS));
    const data = jobInspections.getJobInspectionData(id, { job, readOnly });
    res.json(data);
  })
);

router.post(
  '/:id/inspections/:stage/:section/photos',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  parseInspectionMultipart('photos'),
  asyncHandler((req, res) => {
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
      multipartFiles.forEach((f, idx) => {
        const cap = captions ? captions[idx] : (b.caption || '');
        const p = jobInspections.saveInspectionPhoto({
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
      });
    } else if (Array.isArray(b.photos) && b.photos.length) {
      for (const item of b.photos) {
        if (!item) continue;
        const p = jobInspections.saveInspectionPhoto({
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
      const p = jobInspections.saveInspectionPhoto({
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

    audit.record({
      userId: req.user.id,
      entity: 'job_card_inspection',
      entityId: id,
      action: 'upload_photo',
      after: { stage: String(stage).toUpperCase(), section: String(section).toUpperCase(), count: saved.length },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_photo_uploaded', stage, section });
    const job = loadJob(id);
    const inspections = jobInspections.getJobInspectionData(id, { job, readOnly: false });
    res.status(201).json({ ok: true, photos: saved, photo: saved[0], inspections });
  })
);

router.put(
  '/:id/inspections/:stage/:section/notes',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const { stage, section } = req.params;
    const notes = (req.body && (req.body.notes ?? req.body.remarks)) || '';
    const record = jobInspections.saveSectionNotes({
      jobCardId: id,
      stage,
      section,
      notes,
      userId: req.user.id,
    });
    audit.record({
      userId: req.user.id,
      entity: 'job_card_inspection',
      entityId: id,
      action: 'save_notes',
      after: { stage: record.stage, section: record.section },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_notes_updated', stage: record.stage, section: record.section });
    const job = loadJob(id);
    const inspections = jobInspections.getJobInspectionData(id, { job, readOnly: false });
    res.json({ ok: true, record, inspections });
  })
);

router.patch(
  '/:id/inspections/photos/:photoId',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const photoId = toInt(req.params.photoId);
    const caption = (req.body && req.body.caption) || '';
    const photo = jobInspections.updatePhotoCaption({ jobCardId: id, photoId, caption });
    audit.record({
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
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const photoId = toInt(req.params.photoId);
    const b = req.body || {};
    const f = req.file || (req.files && ((req.files.photo && req.files.photo[0]) || (req.files.photos && req.files.photos[0]))) || null;

    if (!f && !(b.dataUrl || b.data_url || b.image || b.photo)) {
      return res.status(400).json({ error: 'Please capture or choose a replacement photo.' });
    }

    const updated = jobInspections.retakeInspectionPhoto({
      jobCardId: id,
      photoId,
      buffer: f ? f.buffer : null,
      dataUrl: f ? null : (b.dataUrl || b.data_url || b.image || b.photo),
      filename: f ? f.originalname : (b.filename || b.file_name || 'retake.jpg'),
      mimeType: f ? f.mimetype : (b.mimeType || b.mime_type || ''),
      caption: b.caption !== undefined ? b.caption : undefined,
      userId: req.user.id,
    });

    audit.record({
      userId: req.user.id,
      entity: 'job_card_inspection_photo',
      entityId: photoId,
      action: 'retake_photo',
      after: { job_card_id: id, stage: updated.stage, section: updated.section },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_photo_retaken', photo_id: photoId });
    const job = loadJob(id);
    const inspections = jobInspections.getJobInspectionData(id, { job, readOnly: false });
    res.json({ ok: true, photo: updated, inspections });
  })
);

router.delete(
  '/:id/inspections/photos/:photoId',
  requireAuth,
  requireCap(...INSPECTION_WRITE_CAPS),
  mustOwn,
  asyncHandler((req, res) => {
    const id = toInt(req.params.id);
    const photoId = toInt(req.params.photoId);
    const out = jobInspections.deleteInspectionPhoto({ jobCardId: id, photoId });
    audit.record({
      userId: req.user.id,
      entity: 'job_card_inspection_photo',
      entityId: photoId,
      action: 'delete_photo',
      after: { job_card_id: id, stage: out.stage, section: out.section },
    });
    emitter.emit('job_updated', { job_id: id, action: 'inspection_photo_deleted', photo_id: photoId });
    const job = loadJob(id);
    const inspections = jobInspections.getJobInspectionData(id, { job, readOnly: false });
    res.json({ ...out, inspections });
  })
);

module.exports = router;
