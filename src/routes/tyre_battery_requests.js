'use strict';

// Asking for a tyre or a battery, and accounting for the one that came off (PostgreSQL 16+).
// The request is an ordinary MRN carrying tb_request_lines beside it, and every replacement
// stays open until the old unit is accounted for in tb_returns.

const express = require('express');
const { coreDb, workshopDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const tbPg = require('../db/repos/tyreBatteryPostgres');
const { requireAuth, requireCap } = require('../lib/auth');
const jobstate = require('../lib/jobstate');
const permissions = require('../lib/permissions');
const { requireModule } = permissions;
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const tb = require('../lib/tyre_battery');

const fail = (status, msg) => { const e = new Error(msg); e.status = status; throw e; };
const router = express.Router();

const KINDS = ['tyre', 'battery'];
const clean = (v) => (v == null ? null : String(v).trim() || null);
const kindOf = (v) => (KINDS.includes(String(v)) ? String(v) : null);
const isUnitKind = (kind) => kind === 'tyre' || kind === 'battery';
const cleanSerial = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').slice(0, 60);
const FINISHED_STATES = ['scrap', 'lost', 'disposed', 'decommissioned'];
const MAX_PHOTOS = 6;

const ALLOWED_LINES = { tyre: ['tyre', 'tube', 'flap'], battery: ['battery'] };
const LINE_LABEL = { tyre: 'tyre', tube: 'tube', flap: 'flap', battery: 'battery' };
const CONDITIONS = ['repairable', 'retreadable', 'reusable', 'warranty', 'scrap', 'not_returned'];
const REASONS = {
  tyre: ['worn', 'puncture', 'sidewall', 'burst', 'accident', 'rotation', 'planned', 'other'],
  battery: ['low_capacity', 'no_crank', 'leakage', 'damage', 'warranty', 'planned', 'other'],
};

const TB = ['tb_request', 'tb_purchase', 'tb_grn', 'tb_issue'];
const readsTB = permissions.requireView(...TB);

// ---------------------------------------------------------------------------
// Picklist & specifications
// ---------------------------------------------------------------------------
router.get('/specs', requireAuth, asyncHandler(async (req, res) => {
  const kind = kindOf(req.query.kind);
  if (!kind) return res.status(400).json({ error: 'Say whether you want tyres or batteries' });
  res.json((await tbPg.specs({ kind })).specs);
}));

router.get('/reasons', requireAuth, asyncHandler((_req, res) => res.json(REASONS)));

router.get('/specs/resolve', requireAuth, asyncHandler(async (req, res) => {
  const kind = kindOf(req.query.kind);
  if (!kind) return res.status(400).json({ error: 'Say whether you want tyres or batteries' });
  res.json({ parsed: tb.parse(kind, req.query.text || ''), match: null });
}));

router.patch('/specs/:id', requireCap('tb.specs.edit'), asyncHandler(async (req, res) => {
  const updated = await tbPg.patchSpecPrice(req.user, toInt(req.params.id), req.body || {});
  if (!updated) return res.status(404).json({ error: 'No such specification' });
  res.json(updated);
}));

// ---------------------------------------------------------------------------
// Raising the request
// ---------------------------------------------------------------------------
router.post('/requests', requireModule('tb_request'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  require_(b, ['kind', 'lines']);
  const kind = kindOf(b.kind);
  if (!kind) return res.status(400).json({ error: 'Say whether this is for tyres or batteries' });
  const lines = Array.isArray(b.lines) ? b.lines : [];
  if (!lines.length) return res.status(400).json({ error: 'A request needs at least one item on it' });

  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const jobId = toInt(b.job_id) || null;
  let assetId = toInt(b.asset_id);
  if (jobId) {
    const j = await ws.get(`SELECT id, job_no, status, asset_id FROM ${s}.job_cards WHERE id = ?`, [jobId]);
    if (!j) return res.status(404).json({ error: 'Job card not found' });
    const g = jobstate.checkAdd(j, 'tb_request', { user: req.user });
    if (!g.ok) return res.status(g.status).json(g.body);
    if (!assetId) assetId = j.asset_id ? Number(j.asset_id) : null;
  }
  if (!assetId) return res.status(400).json({ error: 'Which vehicle or machine is this for?' });
  const asset = await core.get('SELECT id, code FROM core.assets WHERE id = ?', [assetId]);
  if (!asset) return res.status(400).json({ error: 'That vehicle is not on the register' });

  const prepared = [];
  for (const [i, ln] of lines.entries()) {
    const spec = await core.get('SELECT * FROM core.tb_specs WHERE id = ? AND COALESCE(active, TRUE) = TRUE', [toInt(ln.spec_id)]);
    if (!spec) return res.status(400).json({ error: `Line ${i + 1}: pick the size or rating from the list` });
    if (!ALLOWED_LINES[kind].includes(spec.kind)) {
      return res.status(400).json({ error: `Line ${i + 1}: a ${LINE_LABEL[spec.kind] || spec.kind} does not belong on a ${kind} request` });
    }
    const qty = toNum(ln.qty, 0);
    if (!(qty > 0)) return res.status(400).json({ error: `Line ${i + 1}: how many?` });
    const reason = clean(ln.reason) || clean(b.reason);
    if (!reason || !REASONS[kind].includes(reason)) {
      return res.status(400).json({ error: `Line ${i + 1}: say why it is needed (${REASONS[kind].join(', ')})` });
    }
    const kmRaw = ln.km_reading;
    const km = kmRaw === '' || kmRaw == null ? null : toNum(kmRaw);
    prepared.push({
      spec,
      qty,
      reason,
      position: clean(ln.position),
      km_reading: km != null && km >= 0 ? km : null,
      km_remark: clean(ln.km_remark),
      old_serial: clean(ln.old_serial),
      priority: ['normal', 'urgent', 'breakdown'].includes(String(ln.priority)) ? String(ln.priority) : 'normal',
      notes: clean(ln.notes),
    });
  }

  const wsRow = await core.get('SELECT id FROM core.workshops WHERE LOWER(code) = LOWER(?) LIMIT 1', [s]);
  const wsId = wsRow ? Number(wsRow.id) : (req.user.activeWorkshopId || req.user.workshop_id || 1);
  const defaultLoc = await core.get('SELECT id FROM core.store_locations WHERE active = TRUE ORDER BY is_default DESC, id LIMIT 1');
  const locId = defaultLoc ? Number(defaultLoc.id) : null;
  const today = new Date().toISOString().slice(0, 10);

  const created = await ws.withTransaction(async (txDb) => {
    const r = await txDb.get(`SELECT MAX(CAST(mrn_no AS BIGINT)) AS m FROM ${s}.mrn WHERE mrn_no ~ '^[0-9]+$'`);
    const mrnNo = String((r && r.m ? Number(r.m) : 167442) + 1);
    const insM = await txDb.run(
      `INSERT INTO ${s}.mrn (mrn_no, req_date, asset_id, job_id, purpose, requested_by, status, approval_status, request_type, tb_kind, workshop_id, raised_by_user, target_store_location_id)
       VALUES (?, ?, ?, ?, ?, ?, 'open', 'requested', 'vehicle', ?, ?, ?, ?)`,
      [
        mrnNo, today, asset.id, jobId,
        clean(b.purpose) || (kind === 'tyre' ? 'Tyre replacement' : 'Battery replacement'),
        clean(b.requested_by) || req.user.username, kind, wsId, req.user.id, locId,
      ],
      { returning: 'id' }
    );
    const mrnId = Number(insM.lastInsertRowid);
    const lineIds = [];
    for (const p of prepared) {
      const insL = await txDb.run(
        `INSERT INTO ${s}.mrn_lines (mrn_id, description, qty, unit, category, target_store_location_id)
         VALUES (?, ?, ?, 'nos', ?, ?)`,
        [mrnId, p.spec.label, p.qty, kind === 'tyre' ? 'Tyres & Wheels' : 'Battery', locId],
        { returning: 'id' }
      );
      const lineId = Number(insL.lastInsertRowid);
      lineIds.push(lineId);
      await txDb.run(
        `INSERT INTO ${s}.tb_request_lines (mrn_line_id, kind, spec_id, asset_id, site, position, km_reading, km_remark, reason, priority, old_serial, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [lineId, p.spec.kind, p.spec.id, asset.id, clean(b.site), p.position, p.km_reading, p.km_remark, p.reason, p.priority, p.old_serial, p.notes]
      );
    }
    return { id: mrnId, mrn_no: mrnNo, line_ids: lineIds };
  });
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'mrn',
    entityId: created.id,
    action: 'create',
    after: { mrn_no: created.mrn_no, kind, lines: prepared.length, asset: asset.code },
  }).catch(() => {});
  res.status(201).json({ id: created.id, mrn_no: created.mrn_no, lines: prepared.length, line_ids: created.line_ids });
}));

router.get('/requests', requireAuth, readsTB, asyncHandler(async (req, res) => {
  res.json((await tbPg.requests(req.user, req.query)).requests);
}));

router.get('/requests/:id', requireAuth, readsTB, asyncHandler(async (req, res) => {
  const r = await tbPg.requestById(req.user, toInt(req.params.id));
  if (!r) return res.status(404).json({ error: 'No such request' });
  res.json({ ...r, lines: Array.isArray(r.lines) ? r.lines : [], approvals: Array.isArray(r.approvals) ? r.approvals : [] });
}));

// ---------------------------------------------------------------------------
// Sending to purchasing
// ---------------------------------------------------------------------------
router.post('/requests/:id/purchase', requireModule('tb_purchase'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const m = await ws.get(`SELECT * FROM ${s}.mrn WHERE id = ? AND tb_kind IS NOT NULL`, [toInt(req.params.id)]);
  if (!m) return res.status(404).json({ error: 'That is not a tyre or battery request' });
  if (m.approval_status !== 'approved') {
    return res.status(409).json({
      error: `Request ${m.mrn_no} is ${m.approval_status || 'not approved'} — nothing is sent to be bought before it is approved`,
    });
  }
  if (m.purchase_requested_at) {
    return res.status(409).json({ error: `Request ${m.mrn_no} was already sent to be bought on ${String(m.purchase_requested_at).slice(0, 10)}` });
  }
  const source = ['head_office', 'local_purchase'].includes(String(req.body.purchase_source))
    ? String(req.body.purchase_source) : 'head_office';
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? req.body.date : new Date().toISOString().slice(0, 10);
  await ws.withTransaction(async (txDb) => {
    await txDb.run(
      `UPDATE ${s}.mrn SET purchase_requested_at = ?, purchase_requested_by = ?, purchase_ref = ?, purchase_source = ? WHERE id = ?`,
      [dt, clean(req.body.requested_by) || req.user.username, clean(req.body.purchase_ref), source, m.id]
    );
    await txDb.run(`UPDATE ${s}.mrn_lines SET purchase_source = ? WHERE mrn_id = ?`, [source, m.id]);
  });
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'mrn',
    entityId: m.id,
    action: 'purchase_request',
    after: { mrn_no: m.mrn_no, purchase_source: source, ref: clean(req.body.purchase_ref) },
  }).catch(() => {});
  res.json(await ws.get(`SELECT id, mrn_no, purchase_requested_at, purchase_requested_by, purchase_ref, purchase_source FROM ${s}.mrn WHERE id = ?`, [m.id]));
}));

// ---------------------------------------------------------------------------
// Issuing against an approved request
// ---------------------------------------------------------------------------
router.post('/issue', requireModule('tb_issue'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  require_(b, ['mrn_line_id', 'qty']);
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const line = await ws.get(
    `SELECT l.id, l.mrn_id, l.qty, l.description, m.mrn_no, m.approval_status, m.asset_id, m.job_id,
            r.kind, r.spec_id, r.site, r.position, r.km_reading, r.km_remark, r.old_serial,
            sp.label AS spec_label, sp.unit_price
       FROM ${s}.mrn_lines l
       JOIN ${s}.mrn m ON m.id = l.mrn_id
       JOIN ${s}.tb_request_lines r ON r.mrn_line_id = l.id
       LEFT JOIN core.tb_specs sp ON sp.id = r.spec_id
      WHERE l.id = ?`,
    [toInt(b.mrn_line_id)]
  );
  if (!line) return res.status(404).json({ error: 'That is not a tyre or battery request line' });
  if (line.approval_status !== 'approved') {
    return res.status(409).json({
      error: `Request ${line.mrn_no} is ${line.approval_status || 'not approved'} — it has to be approved before anything leaves the store`,
    });
  }
  const qty = toNum(b.qty, 0);
  if (!(qty > 0)) return res.status(400).json({ error: 'How many are going out?' });
  const alrRow = await ws.get(`SELECT COALESCE(SUM(qty), 0)::double precision AS v FROM ${s}.tyre_battery_issues WHERE mrn_line_id = ?`, [line.id]);
  const already = Number(alrRow?.v || 0);
  if (already + qty > Number(line.qty) + 0.001) {
    return res.status(400).json({ error: `${line.description}: ${line.qty} was approved and ${already} already went out` });
  }
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? b.issue_date : new Date().toISOString().slice(0, 10);
  const priceVal = b.unit_price === '' || b.unit_price == null ? (line.unit_price == null ? null : Number(line.unit_price)) : toNum(b.unit_price);
  const asset = line.asset_id ? await core.get('SELECT id, code, registration, current_project_id FROM core.assets WHERE id = ?', [line.asset_id]) : null;
  const byUnit = isUnitKind(line.kind);
  let wanted = [];
  if (byUnit) {
    wanted = Array.isArray(b.units) ? b.units
      : [{ serial_no: b.serial_no, position: b.position, old_serial: b.old_serial, old_condition: b.old_condition, old_reason: b.old_reason, photo: b.photo }];
    if (!Number.isInteger(qty) || wanted.length !== qty || wanted.some((u) => !cleanSerial(u && u.serial_no))) {
      return res.status(400).json({ error: `Give the serial number of each ${line.kind} going out (${qty}).` });
    }
    if (!line.asset_id) return res.status(400).json({ error: 'This request names no vehicle, so nothing can be fitted.' });
  }
  const projectId = toInt(b.project_id) || (asset ? asset.current_project_id : null);
  const ids = await ws.withTransaction(async (txDb) => {
    const createdIds = [];
    const insertIssue = async (q, serial, position) => {
      const resIss = await txDb.run(
        `INSERT INTO ${s}.tyre_battery_issues
           (kind, issue_date, vehicle, asset_id, project_id, site, qty, qty_raw, category, category_norm,
            min_number, km, unit_price, source, spec_id, mrn_line_id, serial_no, position, issued_by, job_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'request', ?, ?, ?, ?, ?, ?)`,
        [
          line.kind, issueDate, asset ? asset.code : null, line.asset_id || null, projectId || null, line.site || null,
          q, String(q), line.spec_label || line.description, tb.parse(line.kind, line.spec_label || '').spec_key,
          line.mrn_no, line.km_reading == null ? '' : String(line.km_reading),
          priceVal, line.spec_id || null, line.id, serial || null, position || null,
          clean(b.issued_by) || req.user.username, line.job_id || null,
        ],
        { returning: 'id' }
      );
      return Number(resIss.lastInsertRowid);
    };
    if (!byUnit) {
      createdIds.push(await insertIssue(qty, clean(b.serial_no), line.position));
    } else {
      for (const u of wanted) {
        const pos = line.kind === 'tyre' ? (clean(u.position) || line.position || null) : null;
        const serial = cleanSerial(u.serial_no);
        const issId = await insertIssue(1, serial, pos ? pos.toUpperCase() : null);
        let unitId = null;
        if (line.kind === 'tyre') {
          const existing = await txDb.get(`SELECT id FROM ${s}.tyres WHERE UPPER(serial_no) = UPPER(?) LIMIT 1`, [serial]);
          if (existing) {
            unitId = Number(existing.id);
            await txDb.run(`UPDATE ${s}.tyres SET state = 'installed', current_asset_id = ?, position = ? WHERE id = ?`, [line.asset_id, pos ? pos.toUpperCase() : null, unitId]);
          } else {
            const insT = await txDb.run(
              `INSERT INTO ${s}.tyres (serial_no, spec_id, state, current_asset_id, position) VALUES (?, ?, 'installed', ?, ?)`,
              [serial, line.spec_id || null, line.asset_id, pos ? pos.toUpperCase() : null],
              { returning: 'id' }
            );
            unitId = Number(insT.lastInsertRowid);
          }
          await txDb.run(
            `INSERT INTO ${s}.tyre_events (tyre_id, event_type, to_asset_id, position, km_reading, reason, issue_id, user_id, event_date)
             VALUES (?, 'install', ?, ?, ?, ?, ?, ?, ?)`,
            [unitId, line.asset_id, pos ? pos.toUpperCase() : null, line.km_reading || null, 'Issued on request ' + line.mrn_no, issId, req.user.id, issueDate]
          );
        } else if (line.kind === 'battery') {
          const existing = await txDb.get(`SELECT id FROM ${s}.batteries WHERE UPPER(serial_no) = UPPER(?) LIMIT 1`, [serial]);
          if (existing) {
            unitId = Number(existing.id);
            await txDb.run(`UPDATE ${s}.batteries SET state = 'installed', current_asset_id = ? WHERE id = ?`, [line.asset_id, unitId]);
          } else {
            const insB = await txDb.run(
              `INSERT INTO ${s}.batteries (serial_no, spec_id, condition, state, current_asset_id) VALUES (?, ?, 'new', 'installed', ?)`,
              [serial, line.spec_id || null, line.asset_id],
              { returning: 'id' }
            );
            unitId = Number(insB.lastInsertRowid);
          }
        }
        if (unitId) await txDb.run(`UPDATE ${s}.tyre_battery_issues SET unit_id = ? WHERE id = ?`, [unitId, issId]);
        createdIds.push(issId);
      }
    }
    await txDb.run(`UPDATE ${s}.mrn_lines SET qty_issued = COALESCE(qty_issued, 0) + ? WHERE id = ?`, [qty, line.id]);
    return createdIds;
  });
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tyre_battery_issues',
    entityId: ids[0],
    action: 'issue',
    after: { mrn_no: line.mrn_no, kind: line.kind, qty, asset: asset && asset.code },
  }).catch(() => {});
  const dueRow = byUnit
    ? await ws.get(`SELECT COUNT(*)::int AS n FROM ${s}.tyre_battery_issues i WHERE i.id = ANY(?::bigint[]) AND NOT EXISTS (SELECT 1 FROM ${s}.tb_returns r WHERE r.issue_id = i.id)`, [ids])
    : { n: 0 };
  const due = Number(dueRow?.n || 0);
  res.status(201).json({
    id: ids[0],
    ids,
    mrn_no: line.mrn_no,
    kind: line.kind,
    qty,
    old_unit_due: due > 0,
    message: due ? `Issued against ${line.mrn_no}. Record what came off before this is finished.` : `Issued against ${line.mrn_no}.`,
  });
}));

// ---------------------------------------------------------------------------
// What came off (returns)
// ---------------------------------------------------------------------------
router.post('/returns', requireModule('tb_issue'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  require_(b, ['issue_id', 'condition']);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const issue = await ws.get(`SELECT * FROM ${s}.tyre_battery_issues WHERE id = ?`, [toInt(b.issue_id)]);
  if (!issue) return res.status(404).json({ error: 'No such issue' });
  const condition = String(b.condition || '');
  if (!CONDITIONS.includes(condition)) return res.status(400).json({ error: `Say what became of the old one (${CONDITIONS.join(', ')})` });
  const reason = clean(b.exception_reason);
  if (condition === 'not_returned' && !reason) return res.status(400).json({ error: 'Say why the old one is not coming back' });
  const existing = await ws.get(`SELECT id FROM ${s}.tb_returns WHERE issue_id = ?`, [issue.id]);
  if (existing) return res.status(409).json({ error: 'What came off this issue is already recorded' });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.return_date || '')) ? b.return_date : new Date().toISOString().slice(0, 10);
  const serial = clean(b.serial_no);
  const retKind = issue.kind === 'battery' ? 'battery' : 'tyre';
  const ins = await ws.run(
    `INSERT INTO ${s}.tb_returns (issue_id, kind, asset_id, serial_no, condition, exception_reason, km_reading, returned_to, received_by, notes, return_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      issue.id, retKind, issue.asset_id || null, serial, condition, reason,
      b.km_reading == null || b.km_reading === '' ? null : toNum(b.km_reading),
      clean(b.returned_to), clean(b.received_by) || req.user.username, clean(b.notes), date,
    ],
    { returning: 'id' }
  );
  const retId = Number(ins.lastInsertRowid);
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tb_returns',
    entityId: retId,
    action: 'create',
    after: { issue_id: issue.id, condition, kind: retKind },
  }).catch(() => {});
  res.status(201).json(await ws.get(`SELECT * FROM ${s}.tb_returns WHERE id = ?`, [retId]));
}));

router.get('/vehicle/:assetId', requireAuth, permissions.requireView('stores', ...TB), asyncHandler(async (req, res) => {
  res.json(await tbPg.vehicleUnits(req.user, toInt(req.params.assetId)));
}));

// ---------------------------------------------------------------------------
// The tyre register
// ---------------------------------------------------------------------------
router.get('/tyres', requireAuth, permissions.requireView('stores'), asyncHandler(async (req, res) => {
  res.json((await tbPg.listTyres(req.user, req.query)).tyres);
}));

router.get('/tyres/:id', requireAuth, permissions.requireView('stores', 'tb_issue'), asyncHandler(async (req, res) => {
  const data = await tbPg.tyreById(req.user, toInt(req.params.id));
  if (!data) return res.status(404).json({ error: 'No such tyre' });
  res.json({ tyre: data, events: data.events || [], photos: data.photos || [], max_photos: MAX_PHOTOS });
}));

router.post('/tyres/:id/photos', requireModule('tb_issue'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const db = await workshopDb(req.user);
  const tyre = await db.get(`SELECT id FROM ${db.table('tyres')} WHERE id = ?`, [id]);
  if (!tyre) return res.status(404).json({ error: 'No such tyre' });
  const photos = (Array.isArray(req.body.photos) ? req.body.photos : [req.body.photo]).filter(Boolean);
  if (!photos.length) return res.status(400).json({ error: 'No photo given' });
  const seqRow = await db.get(`SELECT COALESCE(MAX(seq), 0)::int AS m FROM ${db.table('tyre_photos')} WHERE tyre_id = ?`, [id]);
  let seq = Number(seqRow?.m || 0);
  for (const p of photos) {
    seq += 1;
    await db.run(
      `INSERT INTO ${db.table('tyre_photos')} (tyre_id, seq, photo, note, uploaded_by) VALUES (?, ?, ?, ?, ?)`,
      [id, seq, String(p), req.body.note || null, req.user ? req.user.id : null]
    );
  }
  res.status(201).json(await db.all(`SELECT * FROM ${db.table('tyre_photos')} WHERE tyre_id = ? ORDER BY seq, id`, [id]));
}));

router.delete('/tyres/:id/photos/:photoId', requireModule('tb_issue'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const db = await workshopDb(req.user);
  const info = await db.run(`DELETE FROM ${db.table('tyre_photos')} WHERE id = ? AND tyre_id = ?`, [toInt(req.params.photoId), id]);
  if (!info.changes) return res.status(404).json({ error: 'Photo not found' });
  res.json(await db.all(`SELECT * FROM ${db.table('tyre_photos')} WHERE tyre_id = ? ORDER BY seq, id`, [id]));
}));

router.post('/tyres/:id/event', requireModule('tb_issue'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const tyreId = toInt(req.params.id);
  const tyre = await ws.get(`SELECT * FROM ${s}.tyres WHERE id = ?`, [tyreId]);
  if (!tyre) return res.status(404).json({ error: 'No such tyre' });
  const type = String(b.event_type || '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.event_date || '')) ? b.event_date : new Date().toISOString().slice(0, 10);
  const reason = clean(b.reason);
  await ws.withTransaction(async (txDb) => {
    if (type === 'install') {
      const assetId = toInt(b.to_asset_id);
      if (!assetId || !(await core.get('SELECT id FROM core.assets WHERE id = ?', [assetId]))) fail(400, 'Which vehicle is it going on?');
      if (!['in_store', 'removed'].includes(tyre.state)) fail(409, `Tyre ${tyre.serial_no} is ${tyre.state}. Only a tyre in the store can be fitted.`);
      await txDb.run(`UPDATE ${s}.tyres SET state = 'installed', current_asset_id = ?, position = ? WHERE id = ?`, [assetId, clean(b.position), tyre.id]);
      await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, to_asset_id, position, reason, user_id, event_date) VALUES (?, 'install', ?, ?, ?, ?, ?)`,
        [tyre.id, assetId, clean(b.position), reason || 'Fitted again', req.user.id, date]
      );
    } else if (type === 'remove') {
      await txDb.run(`UPDATE ${s}.tyres SET state = 'removed', current_asset_id = NULL, position = NULL WHERE id = ?`, [tyre.id]);
      await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, user_id, event_date) VALUES (?, 'remove', ?, ?, ?, ?)`,
        [tyre.id, tyre.current_asset_id || null, reason, req.user.id, date]
      );
    } else if (type === 'return') {
      if (FINISHED_STATES.includes(tyre.state)) fail(409, `Tyre ${tyre.serial_no} is ${tyre.state}.`);
      await txDb.run(`UPDATE ${s}.tyres SET state = 'in_store', current_asset_id = NULL, position = NULL WHERE id = ?`, [tyre.id]);
      await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, user_id, event_date) VALUES (?, 'return', ?, ?, ?, ?)`,
        [tyre.id, tyre.current_asset_id || null, reason, req.user.id, date]
      );
    } else if (['repair', 'retread', 'warranty', 'scrap'].includes(type)) {
      if (FINISHED_STATES.includes(tyre.state)) fail(409, `Tyre ${tyre.serial_no} is ${tyre.state}.`);
      await txDb.run(`UPDATE ${s}.tyres SET state = ?, current_asset_id = NULL, position = NULL WHERE id = ?`, [type, tyre.id]);
      await txDb.run(
        `INSERT INTO ${s}.tyre_events (tyre_id, event_type, from_asset_id, reason, user_id, event_date) VALUES (?, ?, ?, ?, ?, ?)`,
        [tyre.id, type, tyre.current_asset_id || null, reason, req.user.id, date]
      );
    } else fail(400, 'Say what happened to the tyre.');
  });
  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tyre',
    entityId: tyre.id,
    action: 'event',
    after: { event: type },
  }).catch(() => {});
  res.status(201).json(await ws.get(`SELECT * FROM ${s}.tyres WHERE id = ?`, [tyre.id]));
}));

router.get('/returns/outstanding', requireAuth, readsTB, asyncHandler(async (req, res) => {
  res.json((await tbPg.returnsOutstanding(req.user)).outstanding);
}));

router.get('/returns/summary', requireAuth, readsTB, asyncHandler(async (req, res) => {
  res.json([await tbPg.returnsSummary(req.user)]);
}));

module.exports = router;
