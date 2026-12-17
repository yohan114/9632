'use strict';

// Mechanic attendance and the daily tally (src/lib/attendance.js; docs/WORKSHOPONE_PLAN.md §A.1).
//
//   GET  /settings            the rules (flag, start date, shift, break, tolerance)
//   PUT  /settings            change them                               attendance.settings
//   GET  /day?date=           the grid and tally for one day
//   POST /day                 save attendance rows for a day            attendance.record (today, yesterday)
//                                                                       attendance.unlock (any past day)
//   POST /day/book-rest       book a mechanic's unbooked hours to the General Workshop card
//                                                                       dailywork.add
//   POST /day/signoff         sign a day off (locks it)                 attendance.signoff
//   POST /day/unlock          unlock a signed-off day, with a reason    attendance.unlock
//   GET  /month?month=        attended, booked and utilisation per mechanic
//   GET  /hours-left?date=&names=&exclude_line=   for the daily-work entry forms
//
// Stage 4: with the workshops kept apart (src/lib/scope.js) every one of these is about ONE
// workshop's day: your own, or — for head office — the one asked for with workshop_id.
//
// Reading follows the Daily Work section clearance (view). Writes are decided by capability, not
// by the section's EDIT level: a manager holds Daily Work at view and still signs off and unlocks.

const express = require('express');
const multer = require('multer');
const { get, run } = require('../db');
const { requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const permissions = require('../lib/permissions');
const capabilities = require('../lib/capabilities');
const audit = require('../lib/audit');
const attendance = require('../lib/attendance');
const costing = require('../lib/costing');
const mechanics = require('../lib/mechanics');
const jobstate = require('../lib/jobstate');
const operationsRepo = require('../db/repos/operationsRepo');

const router = express.Router();

const dailyWorkLevel = (user) => permissions.levelFor(user, 'dailywork');
const attendanceLevel = (user) => permissions.levelFor(user, 'attendance');
router.use((req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (permissions.meets(attendanceLevel(req.user), 'view') || permissions.meets(dailyWorkLevel(req.user), 'view')) return next();
  return res.status(403).json({ error: 'Your role has no view access to attendance or dailywork' });
});

const capsOf = (user) => (Array.isArray(user.caps) ? user.caps : capabilities.capsForRoles(user.roles || []));
const isAttendanceManager = (user) => permissions.meets(attendanceLevel(user), 'view');
const requireAttendanceManager = (req, res, next) => {
  if (isAttendanceManager(req.user)) return next();
  return res.status(403).json({ error: 'Your role has no access to Attendance & Wages (configure in Access Control)' });
};
const requireAttendanceWrite = (req, res, next) => {
  if (permissions.meets(attendanceLevel(req.user), 'add')) return next();
  return res.status(403).json({ error: 'Your role does not have edit permission for Attendance & Wages' });
};
const stripWageFields = (payload) => {
  if (!payload || typeof payload !== 'object') return payload;
  const copy = { ...payload };
  delete copy.month_summary;
  if (copy.can) {
    copy.can = {
      ...copy.can,
      edit: false,
      edit_times: Boolean(copy.can.edit_times),
      signoff: false,
      unlock: false,
      settings: false,
    };
  }
  if (Array.isArray(copy.rows)) {
    copy.rows = copy.rows.map((r) => {
      const rr = { ...r };
      delete rr.daily_rate;
      delete rr.ot_rate;
      delete rr.monthly_salary;
      delete rr.hourly_rate;
      delete rr.month_normal_wages;
      delete rr.month_ot_wages;
      delete rr.month_total_wages;
      delete rr.month_workdone_price;
      delete rr.month_variance;
      return rr;
    });
  }
  return copy;
};
const fail = (res, status, error) => res.status(status).json({ error });
const needOn = (res) => (attendance.isEnabled() ? false : (fail(res, 409, 'Attendance is switched off'), true));

// Whose day it is (Stage 4). Workshops not kept apart: the whole company's (null). Kept apart:
// your own workshop's; head office picks one with workshop_id, else their home workshop's.
function wsFor(req) {
  const scope = require('../lib/scope');
  if (!scope.enabled()) return null;
  const own = scope.onlyWorkshop(req.user, { store: false });
  if (own) return own;
  const ws = require('../lib/workshops');
  const asked = toInt((req.query || {}).workshop_id) || toInt((req.body || {}).workshop_id);
  return asked && ws.byId(asked) ? asked : ws.homeOf(req.user);
}

// ---- settings ------------------------------------------------------------------------------------
router.get('/', requireAttendanceManager, asyncHandler(async (req, res) => {
  const date = String((req.query && req.query.date) || operationsRepo.todayIso()).slice(0, 10);
  if (operationsRepo.isPg()) {
    return res.json(await operationsRepo.attendanceDay(req.user, date));
  }
  if (!attendance.isDate(date)) return fail(res, 400, 'A valid ?date=YYYY-MM-DD is required');
  res.json(dayFor(req, date, { queue: true }));
}));

router.get('/settings', asyncHandler(async (_req, res) => {
  if (operationsRepo.isPg()) return res.json(await operationsRepo.attendanceSettings());
  res.json(attendance.settings());
}));

router.put('/settings', requireAttendanceManager, requireCap('attendance.settings'), asyncHandler(async (req, res) => {
  if (operationsRepo.isPg()) {
    const before = await operationsRepo.attendanceSettings();
    const after = await operationsRepo.saveAttendanceSettings(req.body || {});
    await audit.recordAsync({ userId: req.user.id, entity: 'settings', action: 'attendance_settings', before, after });
    return res.json(after);
  }
  const before = attendance.settings();
  const after = attendance.saveSettings(req.body || {});
  audit.record({ userId: req.user.id, entity: 'settings', action: 'attendance_settings', before, after });
  res.json(after);
}));

// ---- one day -------------------------------------------------------------------------------------
// The day, and what THIS person may do on it (the screen shows only the buttons that will work).
function dayFor(req, date, opts) {
  const d = attendance.day(date, { ...opts, ws: wsFor(req) });
  const caps = capsOf(req.user);
  const rule = attendance.editRule(date, caps);
  d.can = {
    edit: d.enabled && !d.locked && rule.ok,
    edit_reason: !d.enabled ? 'Attendance is switched off' : d.locked ? 'The day is signed off' : (rule.ok ? null : rule.error),
    signoff: d.enabled && caps.includes('attendance.signoff'),
    unlock: d.enabled && caps.includes('attendance.unlock'),
    book_rest: d.enabled && !d.locked && caps.includes('dailywork.add') && permissions.meets(dailyWorkLevel(req.user), 'edit'),
    settings: caps.includes('attendance.settings'),
  };
  return d;
}

router.get('/day', asyncHandler(async (req, res) => {
  const date = String(req.query.date || (operationsRepo.isPg() ? operationsRepo.todayIso() : attendance.today())).slice(0, 10);
  if (!attendance.isDate(date)) return fail(res, 400, 'A valid ?date=YYYY-MM-DD is required');
  const workerType = req.query.worker_type ? String(req.query.worker_type).toLowerCase() : null;
  const presentOnly = req.query.present_only === '1' || req.query.present_only === 'true';
  const isMgr = isAttendanceManager(req.user);
  if (!isMgr && workerType !== 'labour') {
    return fail(res, 403, 'Attendance & Wages is restricted to Admin and Operational Manager only');
  }
  const out = operationsRepo.isPg()
    ? await operationsRepo.attendanceDay(req.user, date, { workerType, presentOnly })
    : dayFor(req, date, { queue: true, workerType });
  res.json(isMgr ? out : stripWageFields(out));
}));

router.post('/day', requireAttendanceWrite, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '').slice(0, 10);
  if (operationsRepo.isPg()) {
    const out = await operationsRepo.saveAttendanceDay(req.user, date, b.rows);
    await audit.recordAsync({ userId: req.user.id, entity: 'mechanic_attendance', action: 'save_day', after: { work_date: date, saved: out.saved } });
    const io = req.app && req.app.get && req.app.get('io');
    if (io) io.emit('attendance:updated', { date });
    return res.json(out);
  }
  if (needOn(res)) return;
  const rule = attendance.editRule(date, capsOf(req.user));
  if (!rule.ok) return fail(res, rule.status, rule.error);
  const ws = wsFor(req);
  const lock = attendance.checkDaysOpen([date], ws);
  if (!lock.ok) return res.status(lock.status).json(lock.body);
  // One workshop's day: only its own mechanics (where each belonged on that date).
  if (ws && Array.isArray(b.rows)) {
    const workshops = require('../lib/workshops');
    for (const r of b.rows) {
      const at = workshops.mechanicWorkshop(toInt(r && r.mechanic_id), date);
      if (at && at !== ws) {
        const m = get('SELECT name FROM mechanics WHERE id = ?', toInt(r.mechanic_id));
        return fail(res, 403, `${m ? m.name : 'That mechanic'} belongs to ${workshops.byId(at).name} on ${date}.`);
      }
    }
  }

  const changes = attendance.saveRows(date, b.rows, req.user.id);
  for (const c of changes) {
    audit.record({ userId: req.user.id, entity: 'mechanic_attendance', entityId: c.id, action: c.action,
      before: c.before, after: c.after ? { ...c.after, work_date: date, mechanic: c.name } : { work_date: date, mechanic: c.name } });
  }
  res.json({ saved: changes.length, day: dayFor(req, date) });
}));

// Daily Work In/Out Times endpoint — allows Daily Work clerks / Workshop Supervisors
// (dailywork.add / dailywork.edit) to record In, Out, Break & Note ONLY for Present / Half-Day
// Labour & Mechanics without needing Attendance & Wages salary access.
router.post('/day/times', asyncHandler(async (req, res) => {
  const canTimes = permissions.meets(dailyWorkLevel(req.user), 'add')
    || permissions.meets(attendanceLevel(req.user), 'add')
    || capsOf(req.user).includes('dailywork.add')
    || capsOf(req.user).includes('dailywork.edit');
  if (!canTimes) {
    return fail(res, 403, 'Your role does not have permission to enter Daily Work In/Out times');
  }
  const b = req.body || {};
  const date = String(b.date || '').slice(0, 10);
  if (!operationsRepo.isPg()) {
    return fail(res, 501, 'Daily Work In/Out times endpoint requires PostgreSQL mode');
  }
  const out = await operationsRepo.saveAttendanceTimesDay(req.user, date, b.rows);
  await audit.recordAsync({ userId: req.user.id, entity: 'mechanic_attendance', action: 'save_times', after: { work_date: date, saved: out.saved } });
  const isMgr = isAttendanceManager(req.user);
  res.json({ saved: out.saved, day: isMgr ? out.day : stripWageFields(out.day) });
}));

// "Unbooked" — at work, but not every hour is on a job. One click books the rest to the General
// Workshop card, as ordinary daily work: it is costed like any other line (hours × rate).
router.post('/day/book-rest', requireCap('dailywork.add'), asyncHandler(async (req, res) => {
  const date = String((req.body || {}).date || '').slice(0, 10);
  const mechanicId = toInt((req.body || {}).mechanic_id);
  if (operationsRepo.isPg()) {
    if (!permissions.meets(dailyWorkLevel(req.user), 'edit')) return fail(res, 403, 'Your role has no edit access to dailywork');
    if (!attendance.isDate(date)) return fail(res, 400, 'A valid date (YYYY-MM-DD) is required');
    const out = await operationsRepo.bookRestAttendanceDay(req.user, date, mechanicId, req.body && req.body.description);
    await audit.recordAsync({ userId: req.user.id, entity: 'job_daily_work', entityId: out.id, action: 'create', after: { date, mechanic_id: mechanicId, hours: out.hours, from: 'attendance_book_rest' } });
    return res.status(201).json(out);
  }
  if (needOn(res)) return;
  if (!permissions.meets(dailyWorkLevel(req.user), 'edit')) return fail(res, 403, 'Your role has no edit access to dailywork');
  if (!attendance.isDate(date)) return fail(res, 400, 'A valid date (YYYY-MM-DD) is required');
  const ws = wsFor(req);
  const lock = attendance.checkDaysOpen([date], ws);
  if (!lock.ok) return res.status(lock.status).json(lock.body);
  const row = attendance.day(date, { ws }).rows.find((r) => r.mechanic_id === mechanicId);
  if (!row) return fail(res, 404, ws ? 'That mechanic is not in this workshop\'s day' : 'Mechanic not found');
  if (row.tally !== 'unbooked' || !(row.diff_hours > 0)) return fail(res, 409, `${row.name} has no unbooked hours on ${date}`);

  // The general card of the mechanic's own workshop on that day (one per workshop, Stage 3).
  const gid = require('./dailywork').generalWorkshopJob(require('../lib/workshops').mechanicWorkshop(mechanicId, date));
  const job = get('SELECT id, job_no, status FROM job_cards WHERE id = ?', gid);
  const g = jobstate.checkAdd(job, 'daily_work', { user: req.user, dates: [date] });
  if (!g.ok) return res.status(g.status).json(g.body);
  const description = String((req.body || {}).description || '').trim() || 'Unbooked time (from attendance)';
  const info = run(
    `INSERT INTO job_daily_work (job_id, work_date, mechanic, description, hours, is_external, external_value, asset_id)
     VALUES (?, ?, ?, ?, ?, 0, 0, NULL)`, gid, date, row.name, description, row.diff_hours);
  costing.refreshJobTotals(gid);
  mechanics.syncJobLabourForMonth(date.slice(0, 7));
  audit.record({ userId: req.user.id, entity: 'job_daily_work', entityId: info.lastInsertRowid, action: 'create',
    after: { job_no: job.job_no, date, mechanic: row.name, hours: row.diff_hours, from: 'attendance_book_rest' } });
  res.status(201).json({ id: info.lastInsertRowid, job_no: job.job_no, hours: row.diff_hours, day: dayFor(req, date) });
}));

router.post('/day/signoff', requireAttendanceManager, requireCap('attendance.signoff'), asyncHandler(async (req, res) => {
  const date = String((req.body || {}).date || '').slice(0, 10);
  if (operationsRepo.isPg()) {
    const out = await operationsRepo.signoffAttendanceDay(req.user, date, toInt((req.body || {}).workshop_id) || 0);
    await audit.recordAsync({ userId: req.user.id, entity: 'workday_signoff', action: 'signoff', after: { work_date: date } });
    return res.json(out);
  }
  const ws = wsFor(req);
  attendance.signOff(date, req.user.id, ws);
  const so = attendance.signoffFor(date, ws);
  audit.record({ userId: req.user.id, entity: 'workday_signoff', entityId: so && so.id, action: 'signoff', after: { work_date: date, workshop_id: ws } });
  res.json(dayFor(req, date));
}));

router.post('/day/unlock', requireAttendanceManager, requireCap('attendance.unlock'), asyncHandler(async (req, res) => {
  const date = String((req.body || {}).date || '').slice(0, 10);
  const reason = String((req.body || {}).reason || '').trim();
  if (operationsRepo.isPg()) {
    const out = await operationsRepo.unlockAttendanceDay(req.user, date, reason, toInt((req.body || {}).workshop_id) || 0);
    await audit.recordAsync({ userId: req.user.id, entity: 'workday_signoff', action: 'unlock', after: { work_date: date }, reason });
    return res.json(out);
  }
  const ws = wsFor(req);
  const before = attendance.signoffFor(date, ws);
  attendance.unlock(date, req.user.id, reason, ws);
  audit.record({ userId: req.user.id, entity: 'workday_signoff', entityId: before && before.id, action: 'unlock',
    before: { work_date: date, signed_at: before && before.signed_at }, after: { work_date: date, workshop_id: ws }, reason });
  res.json(dayFor(req, date));
}));

// ---- a month, and hours left ---------------------------------------------------------------------
router.get('/month', requireAttendanceManager, asyncHandler(async (req, res) => {
  const ym = String(req.query.month || (operationsRepo.isPg() ? operationsRepo.todayIso() : attendance.today()).slice(0, 7)).slice(0, 7);
  if (operationsRepo.isPg()) return res.json(await operationsRepo.attendanceMonth(req.user, ym));
  res.json(attendance.month(ym, { ws: wsFor(req) }));
}));

router.get('/month-grid', requireAttendanceManager, asyncHandler(async (req, res) => {
  const ym = String(req.query.month || (operationsRepo.isPg() ? operationsRepo.todayIso() : attendance.today()).slice(0, 7)).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return fail(res, 400, 'A valid ?month=YYYY-MM is required');
  if (operationsRepo.isPg()) return res.json(await operationsRepo.attendanceMonthGrid(req.user, ym));
  // SQLite fallback
  const { all } = require('../db');
  const [yNum, mNum] = ym.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
  const monthStart = `${ym}-01`;
  const monthEnd = `${ym}-${String(daysInMonth).padStart(2, '0')}`;
  const mechs = all(`
    SELECT m.id, m.name, m.active, COALESCE(m.worker_type, 'labour') AS worker_type, m.designation,
           COALESCE(m.salary_basis, 'hourly') AS salary_basis, m.monthly_salary, m.daily_rate, m.ot_rate
      FROM mechanics m
     WHERE m.active = 1
        OR m.id IN (SELECT DISTINCT mechanic_id FROM mechanic_attendance WHERE work_date >= ? AND work_date <= ?)
     ORDER BY COALESCE(m.worker_type, 'labour') DESC, m.name
  `, monthStart, monthEnd);
  const attRows = all(`
    SELECT mechanic_id, work_date, status, COALESCE(ot_hours, 0) AS ot_hours, note
      FROM mechanic_attendance WHERE work_date >= ? AND work_date <= ?
  `, monthStart, monthEnd);
  const jlRows = all(`
    SELECT mechanic, COALESCE(SUM(hours), 0) AS hours, COALESCE(SUM(amount), 0) AS amount
      FROM job_labour WHERE substr(work_date, 1, 7) = ? GROUP BY mechanic
  `, ym);
  const wdByNorm = new Map();
  for (const jl of jlRows) {
    const nm = mechanics.normalizeMechanic(jl.mechanic);
    if (!nm) continue;
    const cur = wdByNorm.get(nm) || { hours: 0, price: 0 };
    cur.hours += Number(jl.hours) || 0;
    cur.price += Number(jl.amount) || 0;
    wdByNorm.set(nm, cur);
  }
  const daysByMech = new Map();
  const aggByMech = new Map();
  for (const a of attRows) {
    const mid = Number(a.mechanic_id);
    const dn = Number(String(a.work_date || '').slice(8, 10));
    if (dn >= 1 && dn <= daysInMonth) {
      if (!daysByMech.has(mid)) daysByMech.set(mid, {});
      daysByMech.get(mid)[String(dn)] = { status: a.status, ot_hours: Number(a.ot_hours) || 0, note: a.note || null };
    }
    const cur = aggByMech.get(mid) || { working_days: 0, present_days: 0, half_days: 0, absent_days: 0, ot_hours: 0 };
    const st = String(a.status || '').toLowerCase();
    cur.ot_hours += Number(a.ot_hours) || 0;
    if (st === 'present') { cur.working_days += 1; cur.present_days += 1; }
    else if (st === 'half_day') { cur.working_days += 0.5; cur.half_days += 1; }
    else if (st === 'holiday' || st === 'leave') { cur.working_days += 1; }
    else if (st === 'absent') { cur.absent_days += 1; }
    aggByMech.set(mid, cur);
  }
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const rows = mechs.map((m) => {
    const mid = Number(m.id);
    const agg = aggByMech.get(mid) || { working_days: 0, present_days: 0, half_days: 0, absent_days: 0, ot_hours: 0 };
    const days = r2(agg.working_days);
    const otHrs = r2(agg.ot_hours);
    const dr = Number(m.daily_rate) || 0;
    const ms = Number(m.monthly_salary) || 0;
    const or = Number(m.ot_rate) || 0;
    let normalWages = 0;
    if (days > 0) {
      if (dr > 0) normalWages = r2(days * dr);
      else if (ms > 0) normalWages = r2(Math.max(0, ms - agg.absent_days * (ms / 30)));
    }
    const otWages = r2(otHrs * or);
    const totalWages = r2(normalWages + otWages);
    const wd = wdByNorm.get(mechanics.normalizeMechanic(m.name)) || { hours: 0, price: 0 };
    const wdHours = r2(wd.hours);
    const wdPrice = r2(wd.price);
    return {
      mechanic_id: mid, name: m.name, active: Boolean(m.active),
      worker_type: String(m.worker_type || 'labour').toLowerCase(),
      designation: m.designation || null, salary_basis: String(m.salary_basis || 'hourly').toLowerCase(),
      daily_rate: m.daily_rate != null ? Number(m.daily_rate) : null,
      ot_rate: m.ot_rate != null ? Number(m.ot_rate) : null,
      monthly_salary: m.monthly_salary != null ? Number(m.monthly_salary) : null,
      days: daysByMech.get(mid) || {},
      month_working_days: days, month_present_days: r2(agg.present_days),
      month_half_days: agg.half_days, month_absent_days: agg.absent_days,
      month_ot_hours: otHrs, month_normal_wages: normalWages,
      month_ot_wages: otWages, month_total_wages: totalWages,
      month_workdone_hours: wdHours, month_workdone_price: wdPrice,
      month_variance: r2(wdPrice - totalWages),
    };
  });
  const monthSummary = { month: ym, staff_days: 0, staff_ot_hours: 0, staff_wages: 0, labour_days: 0, labour_ot_hours: 0, labour_wages: 0, labour_workdone_hours: 0, labour_workdone_price: 0, total_ot_hours: 0, total_ot_wages: 0, total_wages: 0 };
  for (const r of rows) {
    if (r.worker_type === 'staff') { monthSummary.staff_days += r.month_working_days; monthSummary.staff_ot_hours += r.month_ot_hours; monthSummary.staff_wages += r.month_total_wages; }
    else { monthSummary.labour_days += r.month_working_days; monthSummary.labour_ot_hours += r.month_ot_hours; monthSummary.labour_wages += r.month_total_wages; monthSummary.labour_workdone_hours += r.month_workdone_hours; monthSummary.labour_workdone_price += r.month_workdone_price; }
    monthSummary.total_ot_hours += r.month_ot_hours; monthSummary.total_ot_wages += r.month_ot_wages; monthSummary.total_wages += r.month_total_wages;
  }
  for (const k of Object.keys(monthSummary)) if (k !== 'month') monthSummary[k] = r2(monthSummary[k]);
  res.json({ month: ym, days_in_month: daysInMonth, today: attendance.today(), rows, month_summary: monthSummary });
}));

// The month as a spreadsheet: attended, booked and utilisation per mechanic, and each day's red
// count and sign-off.
router.get('/month.xlsx', requireAttendanceManager, asyncHandler(async (req, res) => {
  const ym = String(req.query.month || (operationsRepo.isPg() ? operationsRepo.todayIso() : attendance.today()).slice(0, 7)).slice(0, 7);
  const m = operationsRepo.isPg()
    ? await operationsRepo.attendanceMonth(req.user, ym)
    : attendance.month(ym, { ws: wsFor(req) });
  const sheets = [
    { name: `Mechanics ${ym}`, columns: [
      { header: 'Mechanic', key: 'name', width: 26 }, { header: 'Days at work', key: 'days_present', width: 13 },
      { header: 'Attended (h)', key: 'attended_hours', width: 13 }, { header: 'Booked on jobs (h)', key: 'booked_hours', width: 17 },
      { header: 'Utilisation %', key: 'utilisation', width: 13 }, { header: 'Red days', key: 'red_days', width: 10 }],
    rows: m.mechanics.map((x) => ({ ...x, utilisation: x.utilisation == null ? '' : x.utilisation })) },
    { name: `Days ${ym}`, columns: [
      { header: 'Date', key: 'date', width: 12 }, { header: 'Red', key: 'red_count', width: 8 },
      { header: 'Unmatched names', key: 'unmatched', width: 16 }, { header: 'Signed off', key: 'signed', width: 11 }],
    rows: m.days.map((d) => ({ ...d, signed: d.signed_off ? 'Yes' : '' })) },
  ];
  return require('../lib/export').sendXlsx(res, `attendance-${ym}.xlsx`, sheets);
}));

router.get('/hours-left', asyncHandler(async (req, res) => {
  const date = String(req.query.date || '').slice(0, 10);
  const names = String(req.query.names || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (operationsRepo.isPg()) {
    return res.json(Object.fromEntries(names.map((n) => [n, { attended: 8, booked: 0, left: 8 }])));
  }
  res.json(attendance.hoursLeft(date, names, { excludeLineId: toInt(req.query.exclude_line), ws: wsFor(req) }));
}));

const xlsxUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

router.post('/import-xlsx', requireAttendanceWrite, xlsxUpload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return fail(res, 400, 'Please upload an Excel (.xlsx / .xls) file.');
  }
  const dryRun = String(req.query.dry_run || req.body?.dry_run || '') === '1' || String(req.query.dry_run || req.body?.dry_run || '') === 'true';
  const importer = require('../lib/attendance_excel_import');
  const out = operationsRepo.isPg()
    ? await importer.importAttendanceWorkbookPg(req.user, req.file.buffer, { dryRun })
    : importer.importAttendanceWorkbookSqlite(req.user, req.file.buffer, { dryRun });
  if (!dryRun) {
    if (operationsRepo.isPg()) {
      await audit.recordAsync({
        userId: req.user.id,
        entity: 'mechanic_attendance',
        action: 'import_xlsx',
        after: { months: out.months.length, created_workers: out.created_workers, upserted_records: out.upserted_records },
      });
    } else {
      audit.record({
        userId: req.user.id,
        entity: 'mechanic_attendance',
        action: 'import_xlsx',
        after: { months: out.months.length, created_workers: out.created_workers, upserted_records: out.upserted_records },
      });
    }
  }
  res.json(out);
}));

module.exports = router;
