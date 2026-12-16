'use strict';

const express = require('express');
const { get, all, run, tx } = require('../db');
const { clientName } = require('../db/adapter');
const fmmPg = require('../db/repos/filterMechanicsMetersPostgres');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const audit = require('../lib/audit');
const mechanics = require('../lib/mechanics');
const aliases = require('../lib/aliases');

const { requireModule } = require('../lib/permissions');
const router = express.Router();

// Canonical mechanics with their current rate and workshop (safe name dropdown for everyone, rates only for labour view).
router.get('/', asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await fmmPg.listMechanics(req.user, req.query));
  const permissions = require('../lib/permissions');
  const canSeeLabour = req.user && (req.user.roles.includes('admin') || permissions.meets(permissions.effectiveLevel(req.user, 'labour'), 'view'));
  const ws = require('../lib/workshops');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : null;
  const only = require('../lib/scope').onlyWorkshop(req.user) || toInt(req.query.workshop_id) || null;
  const dateLiteral = date ? `'${date}'` : "date('now')";
  const wsOn = ws.mechanicWorkshopSql('m', dateLiteral);
  const rateSql = canSeeLabour
    ? `(SELECT rate FROM labour_rates lr WHERE lr.mechanic = m.name ORDER BY effective_from DESC, id DESC LIMIT 1) AS rate`
    : `NULL AS rate`;

  const statusFilter = req.query.status ? String(req.query.status).toLowerCase() : null;
  const activeParam = req.query.active !== undefined ? req.query.active : null;
  const includeInactive = req.query.include_inactive === '1' || req.query.all === '1';
  const workerTypeFilter = ['labour', 'staff'].includes(String(req.query.worker_type || '').toLowerCase())
    ? String(req.query.worker_type).toLowerCase()
    : null;
  const availDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.available_on || '')) ? String(req.query.available_on) : null;
  const strictAvail = req.query.strict_available === '1' || req.query.strict_available === 'true';

  const whereClauses = [];
  const params = [];

  if (only) {
    whereClauses.push('x.workshop_id = ?');
    params.push(only);
  }
  if (workerTypeFilter) {
    whereClauses.push("COALESCE(x.worker_type, 'labour') = ?");
    params.push(workerTypeFilter);
  }

  // Active / Resigned / Transferred filter logic
  if (!includeInactive) {
    if (activeParam === '1' || statusFilter === 'active') {
      if (date) {
        // Active on that specific date: was not marked resigned before this date
        whereClauses.push("(x.status = 'active' OR (x.left_date IS NOT NULL AND x.left_date > ?))");
        params.push(date);
      } else {
        whereClauses.push("(x.active = 1 AND x.status = 'active')");
      }
    } else if (activeParam === '0' || statusFilter === 'resigned') {
      whereClauses.push("(x.active = 0 OR x.status = 'resigned')");
    } else if (statusFilter && statusFilter !== 'all') {
      whereClauses.push("x.status = ?");
      params.push(statusFilter);
    }
  }

  const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const rows = all(
    `SELECT x.*,
            (SELECT w.name FROM workshops w WHERE w.id = x.workshop_id) AS workshop_name,
            (SELECT w.code FROM workshops w WHERE w.id = x.workshop_id) AS workshop_code
            ${availDate ? ', (SELECT ma.status FROM mechanic_attendance ma WHERE ma.mechanic_id = x.id AND ma.work_date = ? LIMIT 1) AS attendance_status' : ''}
       FROM (SELECT m.*,
                    ${rateSql},
                    ${wsOn} AS workshop_id,
                    (SELECT MAX(mw.from_date) FROM mechanic_workshops mw WHERE mw.mechanic_id = m.id AND mw.from_date > '2000-01-01') AS last_move
               FROM mechanics m) x ${whereSql} ORDER BY x.active DESC, x.name`,
    ...(availDate ? [availDate] : []),
    ...params
  );
  if (availDate) {
    const anyMarked = rows.some((r) => Boolean(r.attendance_status));
    if (anyMarked || strictAvail) {
      return res.json(rows.filter((r) => r.attendance_status === 'present' || r.attendance_status === 'half_day'));
    }
  }
  // Without Labour the rate comes back null rather than being dropped: this tree's own
  // "sanitize financial and rate data" test pins that shape, and the lineage that wanted the key
  // absent entirely is not the one being kept. The list stays open either way, because the names
  // fill the daily-work and crew pickers.
  res.json(rows);
}));

// Single mechanic details with transfer history and labour rate history

router.post('/', requireCap('mechanics.create', 'attendance.record'), asyncHandler(async (req, res) => {
  require_(req.body, ['name']);
  if (clientName === 'postgres') return res.status(201).json(await fmmPg.createMechanic(req.user, req.body));
  const m = mechanics.findOrCreateMechanic(req.body.name);
  const b = req.body || {};
  const wt = ['labour', 'staff'].includes(String(b.worker_type || '').toLowerCase()) ? String(b.worker_type).toLowerCase() : null;
  const sb = ['hourly', 'daily', 'monthly'].includes(String(b.salary_basis || '').toLowerCase()) ? String(b.salary_basis).toLowerCase() : null;
  if (wt) run('UPDATE mechanics SET worker_type = ? WHERE id = ?', wt, m.id);
  if (b.designation !== undefined) run('UPDATE mechanics SET designation = ? WHERE id = ?', b.designation || null, m.id);
  if (sb) run('UPDATE mechanics SET salary_basis = ? WHERE id = ?', sb, m.id);
  if (b.monthly_salary !== undefined) run('UPDATE mechanics SET monthly_salary = ? WHERE id = ?', b.monthly_salary === '' || b.monthly_salary == null ? null : Number(b.monthly_salary), m.id);
  if (b.daily_rate !== undefined) run('UPDATE mechanics SET daily_rate = ? WHERE id = ?', b.daily_rate === '' || b.daily_rate == null ? null : Number(b.daily_rate), m.id);
  if (b.ot_rate !== undefined) run('UPDATE mechanics SET ot_rate = ? WHERE id = ?', b.ot_rate === '' || b.ot_rate == null ? null : Number(b.ot_rate), m.id);
  if (b.hourly_rate != null && b.hourly_rate !== '' && Number.isFinite(Number(b.hourly_rate))) {
    run("INSERT INTO labour_rates (mechanic, rate, effective_from) VALUES (?, ?, date('now'))", m.name, Number(b.hourly_rate));
  }
  audit.record({ userId: req.user.id, entity: 'mechanic', entityId: m.id, action: 'create' });
  res.status(201).json(get('SELECT * FROM mechanics WHERE id = ?', m.id));
}));

// Mark a labourer as Resigned / Left (hides from future daily workdone & attendance)
router.post('/:id/resign', requireCap('mechanics.create', 'mechanics.edit', 'labour.rates.edit', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (clientName === 'postgres') {
    const out = await fmmPg.setMechanicActive(req.user, id, false);
    if (!out) return res.status(404).json({ error: 'Mechanic not found' });
    return res.json(out);
  }
  const m = get('SELECT * FROM mechanics WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'Mechanic not found' });
  const leftDate = req.body.left_date || new Date().toISOString().slice(0, 10);
  const leftReason = req.body.left_reason || 'Resigned';
  const notes = req.body.notes != null ? req.body.notes : m.notes;
  run(
    `UPDATE mechanics SET active = 0, status = 'resigned', left_date = ?, left_reason = ?, notes = ? WHERE id = ?`,
    leftDate, leftReason, notes, id
  );
  audit.record({ userId: req.user.id, entity: 'mechanic', entityId: id, action: 'resign', details: { leftDate, leftReason, notes } });
  res.json(get('SELECT * FROM mechanics WHERE id = ?', id));
}));

// Reinstate a previously departed labourer back to active status
router.post('/:id/reinstate', requireCap('mechanics.create', 'mechanics.edit', 'labour.rates.edit', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (clientName === 'postgres') {
    const out = await fmmPg.setMechanicActive(req.user, id, true);
    if (!out) return res.status(404).json({ error: 'Mechanic not found' });
    return res.json(out);
  }
  const m = get('SELECT * FROM mechanics WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'Mechanic not found' });
  run(
    `UPDATE mechanics SET active = 1, status = 'active', left_date = NULL, left_reason = NULL WHERE id = ?`,
    id
  );
  audit.record({ userId: req.user.id, entity: 'mechanic', entityId: id, action: 'reinstate' });
  res.json(get('SELECT * FROM mechanics WHERE id = ?', id));
}));

// Transfer labourer to another site / workshop from a date
router.post('/:id/transfer', requireCap('mechanics.move', 'workshops.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (clientName === 'postgres') return res.json(await fmmPg.transferMechanic(req.user, id, req.body));
  const m = get('SELECT * FROM mechanics WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'Mechanic not found' });
  require_(req.body, ['workshop_id']);
  const targetWsId = toInt(req.body.workshop_id);
  const fromDate = req.body.from_date || new Date().toISOString().slice(0, 10);
  const note = req.body.note || 'Transferred to site workshop';
  const ws = require('../lib/workshops');
  const result = ws.moveMechanic(req.user, id, targetWsId, fromDate, note);
  // Ensure active status
  run(`UPDATE mechanics SET active = 1, status = 'active' WHERE id = ?`, id);
  audit.record({ userId: req.user.id, entity: 'mechanic', entityId: id, action: 'transfer', details: { targetWsId, fromDate, note } });
  res.json(result);
}));

// Update mechanic profile fields
router.patch('/:id', requireCap('mechanics.create', 'mechanics.edit', 'labour.rates.edit', 'attendance.record'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (clientName === 'postgres') {
    const out = await fmmPg.updateMechanic(req.user, id, req.body);
    if (!out) return res.status(404).json({ error: 'Mechanic not found' });
    return res.json(out);
  }
  const m = get('SELECT * FROM mechanics WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'Mechanic not found' });
  const b = req.body || {};
  if (b.name) {
    const norm = mechanics.normalizeMechanic(b.name);
    run('UPDATE mechanics SET name = ?, name_norm = ? WHERE id = ?', b.name, norm, id);
  }
  if (b.status !== undefined) run('UPDATE mechanics SET status = ? WHERE id = ?', b.status, id);
  if (b.left_date !== undefined) run('UPDATE mechanics SET left_date = ? WHERE id = ?', b.left_date, id);
  if (b.left_reason !== undefined) run('UPDATE mechanics SET left_reason = ? WHERE id = ?', b.left_reason, id);
  if (b.notes !== undefined) run('UPDATE mechanics SET notes = ? WHERE id = ?', b.notes, id);
  if (b.active !== undefined) run('UPDATE mechanics SET active = ? WHERE id = ?', b.active ? 1 : 0, id);
  if (['labour', 'staff'].includes(String(b.worker_type || '').toLowerCase())) {
    run('UPDATE mechanics SET worker_type = ? WHERE id = ?', String(b.worker_type).toLowerCase(), id);
  }
  if (b.designation !== undefined) run('UPDATE mechanics SET designation = ? WHERE id = ?', b.designation || null, id);
  if (['hourly', 'daily', 'monthly'].includes(String(b.salary_basis || '').toLowerCase())) {
    run('UPDATE mechanics SET salary_basis = ? WHERE id = ?', String(b.salary_basis).toLowerCase(), id);
  }
  if (b.monthly_salary !== undefined) run('UPDATE mechanics SET monthly_salary = ? WHERE id = ?', b.monthly_salary === '' || b.monthly_salary == null ? null : Number(b.monthly_salary), id);
  if (b.daily_rate !== undefined) run('UPDATE mechanics SET daily_rate = ? WHERE id = ?', b.daily_rate === '' || b.daily_rate == null ? null : Number(b.daily_rate), id);
  if (b.ot_rate !== undefined) run('UPDATE mechanics SET ot_rate = ? WHERE id = ?', b.ot_rate === '' || b.ot_rate == null ? null : Number(b.ot_rate), id);
  if (b.hourly_rate != null && b.hourly_rate !== '' && Number.isFinite(Number(b.hourly_rate))) {
    const targetName = b.name ? String(b.name).trim() : m.name;
    run("INSERT INTO labour_rates (mechanic, rate, effective_from) VALUES (?, ?, date('now'))", targetName, Number(b.hourly_rate));
  }
  audit.record({ userId: req.user.id, entity: 'mechanic', entityId: id, action: 'update', details: b });
  res.json(get('SELECT * FROM mechanics WHERE id = ?', id));
}));

// Preview a resolution (read-only).
router.post('/resolve', asyncHandler((req, res) => {
  require_(req.body, ['text']);
  if (clientName === 'postgres') return res.json({ split: mechanics.splitMechanics(req.body.text), resolved: { resolved: false, name: req.body.text } });
  res.json({ split: mechanics.splitMechanics(req.body.text), resolved: mechanics.lookupMechanic(req.body.text) });
}));

// Labour rates (effective-dated). Gated on labour clearance.
router.get('/rates', requireModule('labour'), asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await fmmPg.listRates(req.user));
  res.json(all('SELECT * FROM labour_rates ORDER BY mechanic, effective_from DESC'));
}));

router.post('/rates', requireCap('labour.rates.edit'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['mechanic', 'rate']);
  if (clientName === 'postgres') return res.status(201).json(await fmmPg.upsertRate(req.user, { role: b.mechanic, rate: b.rate, effective_from: b.effective_from }));
  const m = mechanics.findOrCreateMechanic(b.mechanic); // keep the registry in step
  const info = run('INSERT INTO labour_rates (mechanic, rate, effective_from) VALUES (?, ?, ?)',
    m.name, toNum(b.rate), b.effective_from || new Date().toISOString().slice(0, 10));
  audit.record({ userId: req.user.id, entity: 'labour_rate', entityId: info.lastInsertRowid, action: 'create' });
  res.status(201).json(get('SELECT * FROM labour_rates WHERE id = ?', info.lastInsertRowid));
}));

// Labour names that appear in the daily-work log but have NO hourly rate yet. Gated on labour clearance.
router.get('/unassigned', requireModule('labour'), asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await fmmPg.listUnassignedMechanics(req.user));
  const rated = new Set(
    all('SELECT DISTINCT mechanic FROM labour_rates').map((r) => mechanics.normalizeMechanic(r.mechanic))
  );
  const acc = new Map(); // canonicalNorm -> { name, norm, entries, resolved, resolvedName }
  // Step 2c: names from your own workshops' daily work.
  const scope = require('../lib/scope');
  for (const row of all(
    `SELECT w.mechanic, COUNT(*) c FROM job_daily_work w LEFT JOIN job_cards j ON j.id = w.job_id
      WHERE w.mechanic IS NOT NULL AND w.mechanic <> ''${scope.wsSql('j.workshop_id', scope.reach(req.user))} GROUP BY w.mechanic`
  )) {
    for (const raw of mechanics.splitMechanics(row.mechanic)) {
      const norm = mechanics.normalizeMechanic(raw);
      if (!norm) continue;
      const look = mechanics.lookupMechanic(raw);
      const canonicalNorm = look.resolved ? mechanics.normalizeMechanic(look.name) : norm;
      if (rated.has(canonicalNorm)) continue; // already has a rate
      const cur = acc.get(canonicalNorm) || {
        name: look.resolved ? look.name : raw, norm: canonicalNorm, entries: 0,
        resolved: look.resolved, resolvedName: look.resolved ? look.name : null,
      };
      cur.entries += row.c;
      acc.set(canonicalNorm, cur);
    }
  }
  res.json([...acc.values()].sort((a, b) => b.entries - a.entries));
}));

// The pending mechanic-name queue (mirrors the asset alias queue). Gated on aliases clearance.
router.get('/aliases', requireModule('aliases'), asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await fmmPg.listMechanicAliases(req.user));
  res.json(aliases.queryAliasQueue({
    table: 'mechanic_aliases',
    targetTable: 'mechanics',
    targetIdCol: 'mechanic_id',
    targetNameCol: 'name',
    targetAlias: 'mechanic_name',
    resolved: req.query.resolved,
    q: req.query.q,
    limit: req.query.limit,
  }));
}));

// One mechanic's record. LAST among the GETs on purpose: '/:id' matches a single segment, so while
// it sat above them it swallowed /rates, /unassigned and /aliases -- Express takes the first route
// that matches, and those three never ran at all. Their handlers were dead code and the screens
// that call them got a 404 for a mechanic named "rates". Anything added below this line will be
// swallowed the same way, so add it above.
router.get('/:id', requireModule('labour'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (clientName === 'postgres') {
    const data = await fmmPg.getMechanicById(req.user, id);
    if (!data) return res.status(404).json({ error: 'Mechanic not found' });
    return res.json({ mechanic: data, transfers: data.history || [], rates: [] });
  }
  const m = get('SELECT * FROM mechanics WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'Mechanic not found' });
  const ws = require('../lib/workshops');
  const currentWsId = ws.mechanicWorkshop(id);
  const currentWs = currentWsId ? ws.byId(currentWsId) : null;
  const history = ws.mechanicHistory(id);
  const rates = all('SELECT * FROM labour_rates WHERE mechanic = ? ORDER BY effective_from DESC, id DESC', m.name);
  res.json({
    mechanic: {
      ...m,
      workshop_id: currentWsId,
      workshop_name: currentWs ? currentWs.name : null,
      workshop_code: currentWs ? currentWs.code : null,
    },
    transfers: history,
    rates,
  });
}));

router.post('/aliases/:id/link', requireCap('aliases.mechanic.resolve'), asyncHandler(async (req, res) => {
  require_(req.body, ['mechanic_id']);
  const id = toInt(req.params.id);
  if (clientName === 'postgres') return res.json(await fmmPg.linkMechanicAlias(req.user, id, toInt(req.body.mechanic_id)));
  if (!get('SELECT id FROM mechanic_aliases WHERE id = ?', id)) return res.status(404).json({ error: 'Alias not found' });
  if (!get('SELECT id FROM mechanics WHERE id = ?', toInt(req.body.mechanic_id))) return res.status(400).json({ error: 'Unknown mechanic' });
  const updated = mechanics.linkMechanicAlias(id, toInt(req.body.mechanic_id));
  audit.record({ userId: req.user.id, entity: 'mechanic_alias', entityId: id, action: 'link' });
  res.json(updated);
}));

module.exports = router;
