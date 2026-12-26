'use strict';

// Mechanic attendance and the daily tally (PostgreSQL 16+).

const express = require('express');
const multer = require('multer');
const { requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const permissions = require('../lib/permissions');
const capabilities = require('../lib/capabilities');
const audit = require('../lib/audit');
const attendance = require('../lib/attendance');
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

router.get('/', requireAttendanceManager, asyncHandler(async (req, res) => {
  const date = String((req.query && req.query.date) || operationsRepo.todayIso()).slice(0, 10);
  res.json(await operationsRepo.attendanceDay(req.user, date));
}));

router.get('/settings', asyncHandler(async (_req, res) => {
  res.json(await operationsRepo.attendanceSettings());
}));

router.put('/settings', requireAttendanceManager, requireCap('attendance.settings'), asyncHandler(async (req, res) => {
  const before = await operationsRepo.attendanceSettings();
  const after = await operationsRepo.saveAttendanceSettings(req.body || {});
  await audit.recordAsync({ userId: req.user.id, entity: 'settings', action: 'attendance_settings', before, after });
  res.json(after);
}));

router.get('/day', asyncHandler(async (req, res) => {
  const date = String(req.query.date || operationsRepo.todayIso()).slice(0, 10);
  if (!attendance.isDate(date)) return fail(res, 400, 'A valid ?date=YYYY-MM-DD is required');
  const workerType = req.query.worker_type ? String(req.query.worker_type).toLowerCase() : null;
  const presentOnly = req.query.present_only === '1' || req.query.present_only === 'true';
  const isMgr = isAttendanceManager(req.user);
  if (!isMgr && workerType !== 'labour') {
    return fail(res, 403, 'Attendance & Wages is restricted to Admin and Operational Manager only');
  }
  const out = await operationsRepo.attendanceDay(req.user, date, { workerType, presentOnly });
  res.json(isMgr ? out : stripWageFields(out));
}));

router.post('/day', requireAttendanceWrite, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const date = String(b.date || '').slice(0, 10);
  const out = await operationsRepo.saveAttendanceDay(req.user, date, b.rows);
  await audit.recordAsync({ userId: req.user.id, entity: 'mechanic_attendance', action: 'save_day', after: { work_date: date, saved: out.saved } });
  const io = req.app && req.app.get && req.app.get('io');
  if (io) io.emit('attendance:updated', { date });
  res.json(out);
}));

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
  const out = await operationsRepo.saveAttendanceTimesDay(req.user, date, b.rows);
  await audit.recordAsync({ userId: req.user.id, entity: 'mechanic_attendance', action: 'save_times', after: { work_date: date, saved: out.saved } });
  const isMgr = isAttendanceManager(req.user);
  res.json({ saved: out.saved, day: isMgr ? out.day : stripWageFields(out.day) });
}));

router.post('/day/book-rest', requireCap('dailywork.add'), asyncHandler(async (req, res) => {
  const date = String((req.body || {}).date || '').slice(0, 10);
  const mechanicId = toInt((req.body || {}).mechanic_id);
  if (!permissions.meets(dailyWorkLevel(req.user), 'edit')) return fail(res, 403, 'Your role has no edit access to dailywork');
  if (!attendance.isDate(date)) return fail(res, 400, 'A valid date (YYYY-MM-DD) is required');
  const out = await operationsRepo.bookRestAttendanceDay(req.user, date, mechanicId, req.body && req.body.description);
  await audit.recordAsync({ userId: req.user.id, entity: 'job_daily_work', entityId: out.id, action: 'create', after: { date, mechanic_id: mechanicId, hours: out.hours, from: 'attendance_book_rest' } });
  res.status(201).json(out);
}));

router.post('/day/signoff', requireAttendanceManager, requireCap('attendance.signoff'), asyncHandler(async (req, res) => {
  const date = String((req.body || {}).date || '').slice(0, 10);
  const out = await operationsRepo.signoffAttendanceDay(req.user, date, toInt((req.body || {}).workshop_id) || 0);
  await audit.recordAsync({ userId: req.user.id, entity: 'workday_signoff', action: 'signoff', after: { work_date: date } });
  res.json(out);
}));

router.post('/day/unlock', requireAttendanceManager, requireCap('attendance.unlock'), asyncHandler(async (req, res) => {
  const date = String((req.body || {}).date || '').slice(0, 10);
  const reason = String((req.body || {}).reason || '').trim();
  const out = await operationsRepo.unlockAttendanceDay(req.user, date, reason, toInt((req.body || {}).workshop_id) || 0);
  await audit.recordAsync({ userId: req.user.id, entity: 'workday_signoff', action: 'unlock', after: { work_date: date }, reason });
  res.json(out);
}));

router.get('/month', requireAttendanceManager, asyncHandler(async (req, res) => {
  const ym = String(req.query.month || operationsRepo.todayIso().slice(0, 7)).slice(0, 7);
  res.json(await operationsRepo.attendanceMonth(req.user, ym));
}));

router.get('/month-grid', requireAttendanceManager, asyncHandler(async (req, res) => {
  const ym = String(req.query.month || operationsRepo.todayIso().slice(0, 7)).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return fail(res, 400, 'A valid ?month=YYYY-MM is required');
  res.json(await operationsRepo.attendanceMonthGrid(req.user, ym));
}));

router.get('/month.xlsx', requireAttendanceManager, asyncHandler(async (req, res) => {
  const ym = String(req.query.month || operationsRepo.todayIso().slice(0, 7)).slice(0, 7);
  const m = await operationsRepo.attendanceMonth(req.user, ym);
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
  const names = String(req.query.names || '').split('|').map((s) => s.trim()).filter(Boolean);
  res.json(Object.fromEntries(names.map((n) => [n, { attended: 8, booked: 0, left: 8 }])));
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
  const out = await importer.importAttendanceWorkbookPg(req.user, req.file.buffer, { dryRun });
  if (!dryRun) {
    await audit.recordAsync({
      userId: req.user.id,
      entity: 'mechanic_attendance',
      action: 'import_xlsx',
      after: { months: out.months.length, created_workers: out.created_workers, upserted_records: out.upserted_records },
    });
  }
  res.json(out);
}));

module.exports = router;
