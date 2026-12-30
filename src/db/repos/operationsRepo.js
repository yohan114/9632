'use strict';

const { coreDb, workshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const { resolveAsset } = require('./assetsRepo');
const scope = require('../../lib/scope');
const workshops = require('../../lib/workshops');
const jobstate = require('../../lib/jobstate');
const audit = require('../../lib/audit');
const { isAdmin } = require('../../lib/access_rules');
const { hasCap } = require('../../lib/auth');
const {
  toIsoDate,
  loadLabourRateContextPg,
  computeEntryLabour,
  refreshJobCardsTotalsPg,
  syncJobLabourForMonthPg,
} = require('./dailyWorkLabourPostgres');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');

const isPg = () => true;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayIso = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());

async function getSetting(key, fallback) {
  const row = await coreDb().get('SELECT value FROM core.settings WHERE key = ?', [key]);
  return row && row.value !== undefined && row.value !== null ? row.value : fallback;
}

async function attendanceSettings() {
  const rows = await coreDb().all("SELECT key, value FROM core.settings WHERE key LIKE 'attendance.%'");
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const get = (k, fb) => (map.has(k) && map.get(k) != null ? map.get(k) : fb);
  return {
    enabled: String(get('attendance.enabled', '0')) === '1',
    start_date: String(get('attendance.start_date', '2026-01-01')),
    shift_start: String(get('attendance.shift_start', '08:00')),
    shift_end: String(get('attendance.shift_end', '17:00')),
    break_minutes: Number(get('attendance.break_minutes', '60')) || 60,
    tolerance_minutes: Number(get('attendance.tolerance_minutes', '30')) || 30,
  };
}

async function attendanceDay(user, date, optsArg = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const mechanics = require('../../lib/mechanics');
  const { tallyOne } = require('../../lib/attendance');
  const wtFilter = ['labour', 'staff'].includes(String(optsArg.workerType || '').toLowerCase())
    ? String(optsArg.workerType).toLowerCase()
    : null;
  const ym = String(date || todayIso()).slice(0, 7);
  const [cfg, allMechs, attRows, monthAttRows, monthJlRows, workLines, aliasRows, signoff] = await Promise.all([
    attendanceSettings(),
    db.all(`
      SELECT id, name, COALESCE(active, TRUE) AS active, CAST(left_date AS TEXT) AS left_date,
             COALESCE(worker_type, 'labour') AS worker_type, designation,
             COALESCE(salary_basis, 'hourly') AS salary_basis, monthly_salary, daily_rate, ot_rate,
             (SELECT lr.rate FROM ${s}.labour_rates lr WHERE lr.mechanic = m.name ORDER BY lr.effective_from DESC, lr.id DESC LIMIT 1) AS hourly_rate
        FROM ${s}.mechanics m
       ORDER BY LOWER(name), id
    `),
    db.all(`SELECT * FROM ${s}.mechanic_attendance WHERE work_date = ?`, [date]),
    db.all(
      `SELECT mechanic_id, status, time_in, time_out, break_minutes, COALESCE(ot_hours, 0)::double precision AS ot_hours
         FROM ${s}.mechanic_attendance
        WHERE TO_CHAR(work_date, 'YYYY-MM') = ?`,
      [ym]
    ),
    db.all(
      `SELECT mechanic,
              COALESCE(SUM(hours), 0)::double precision AS hours,
              COALESCE(SUM(amount), 0)::double precision AS amount
         FROM ${s}.job_labour
        WHERE TO_CHAR(work_date, 'YYYY-MM') = ?
        GROUP BY mechanic`,
      [ym]
    ),
    db.all(
      `SELECT w.id, w.job_id, w.mechanic, w.hours, w.description, j.job_no, j.workshop_id
         FROM ${s}.job_daily_work w
         JOIN ${s}.job_cards j ON j.id = w.job_id
        WHERE w.work_date = ? AND COALESCE(w.is_external, FALSE) = FALSE
        ORDER BY w.id`,
      [date]
    ),
    db.all(`SELECT raw_norm, mechanic_id FROM ${s}.mechanic_aliases WHERE mechanic_id IS NOT NULL`),
    db.get(
      `SELECT so.*, su.username AS signed_by_name, uu.username AS unlocked_by_name
         FROM ${s}.workday_signoffs so
         LEFT JOIN core.users su ON su.id = so.signed_by
         LEFT JOIN core.users uu ON uu.id = so.unlocked_by
        WHERE so.work_date = ?
        ORDER BY so.id DESC LIMIT 1`,
      [date]
    ),
  ]);

  const mechByNorm = new Map();
  for (const m of allMechs) {
    const nm = mechanics.normalizeMechanic(m.name);
    if (nm && !mechByNorm.has(nm)) mechByNorm.set(nm, Number(m.id));
  }
  const aliasByNorm = new Map();
  for (const al of aliasRows) {
    if (al.raw_norm && al.mechanic_id != null) aliasByNorm.set(String(al.raw_norm), Number(al.mechanic_id));
  }

  const byMech = new Map();
  const unmatchedMap = new Map();
  for (const w of workLines) {
    const hours = Number(w.hours) || 0;
    const line = {
      id: Number(w.id),
      job_id: Number(w.job_id),
      job_no: w.job_no || '',
      workshop_id: w.workshop_id != null ? Number(w.workshop_id) : null,
      hours,
      crew: w.mechanic || '',
      description: w.description || '',
    };
    const names = mechanics.splitMechanics(w.mechanic);
    if (!names.length) {
      if (!hours) continue;
      const u = unmatchedMap.get('') || { name: '', hours: 0, lines: [] };
      u.hours += hours;
      u.lines.push(line);
      unmatchedMap.set('', u);
      continue;
    }
    for (const raw of names) {
      const norm = mechanics.normalizeMechanic(raw);
      const mid = mechByNorm.get(norm) || aliasByNorm.get(norm) || null;
      if (mid) {
        const b = byMech.get(mid) || { hours: 0, lines: [] };
        b.hours += hours;
        b.lines.push(line);
        byMech.set(mid, b);
      } else {
        const u = unmatchedMap.get(norm) || { name: raw, hours: 0, lines: [] };
        u.hours += hours;
        u.lines.push(line);
        unmatchedMap.set(norm, u);
      }
    }
  }

  const attByMech = new Map(attRows.map((r) => [Number(r.mechanic_id), r]));
  const mechs = allMechs.filter((m) => {
    const wt = String(m.worker_type || 'labour').toLowerCase();
    if (wtFilter && wt !== wtFilter) return false;
    const id = Number(m.id);
    const leftDate = m.left_date ? String(m.left_date).slice(0, 10) : null;
    if (attByMech.has(id) || byMech.has(id)) return true;
    if (m.active && (!leftDate || leftDate > date)) return true;
    if (leftDate && leftDate > date) return true;
    return false;
  });

  const monthAggByMech = new Map();
  for (const mr of (monthAttRows || [])) {
    const mid = Number(mr.mechanic_id);
    const cur = monthAggByMech.get(mid) || { working_days: 0, present_days: 0, half_days: 0, absent_days: 0, ot_hours: 0, attended_hours: 0 };
    const st = String(mr.status || '').toLowerCase();
    const ot = Number(mr.ot_hours) || 0;
    cur.ot_hours += ot;
    if (st === 'present') {
      cur.working_days += 1;
      cur.present_days += 1;
      let hrs = 8;
      if (mr.time_in && mr.time_out && /^\d{2}:\d{2}/.test(mr.time_in) && /^\d{2}:\d{2}/.test(mr.time_out)) {
        const [h1, m1] = String(mr.time_in).split(':').map(Number);
        const [h2, m2] = String(mr.time_out).split(':').map(Number);
        let span = (h2 * 60 + m2) - (h1 * 60 + m1);
        if (span < 0) span += 1440;
        const mins = span - (Number(mr.break_minutes) || 0);
        if (mins > 0) hrs = mins / 60;
      }
      cur.attended_hours += hrs;
    } else if (st === 'half_day') {
      cur.working_days += 0.5;
      cur.half_days += 1;
      cur.attended_hours += 4;
    } else if (st === 'holiday' || st === 'leave') {
      cur.working_days += 1;
    } else if (st === 'absent') {
      cur.absent_days += 1;
    }
    monthAggByMech.set(mid, cur);
  }

  const calcWorkerMonthWages = (m, agg) => {
    const days = r2(agg.working_days);
    const otHrs = r2(agg.ot_hours);
    const dailyRate = m.daily_rate != null ? Number(m.daily_rate) : 0;
    const monthlySal = m.monthly_salary != null ? Number(m.monthly_salary) : 0;
    const hourlyRate = m.hourly_rate != null ? Number(m.hourly_rate) : 0;
    const otRate = m.ot_rate != null ? Number(m.ot_rate) : 0;
    const basis = String(m.salary_basis || 'hourly').toLowerCase();
    let normalWages = 0;
    if (days > 0) {
      if ((basis === 'daily' || dailyRate > 0) && dailyRate > 0) {
        normalWages = r2(days * dailyRate);
      } else if (monthlySal > 0) {
        normalWages = r2(Math.max(0, monthlySal - agg.absent_days * (monthlySal / 30)));
      } else if (hourlyRate > 0) {
        normalWages = r2(agg.attended_hours * hourlyRate);
      }
    }
    const otWages = r2(otHrs * otRate);
    return {
      month_working_days: days,
      month_present_days: r2(agg.present_days),
      month_half_days: agg.half_days,
      month_absent_days: agg.absent_days,
      month_ot_hours: otHrs,
      month_normal_wages: normalWages,
      month_ot_wages: otWages,
      month_total_wages: r2(normalWages + otWages),
    };
  };

  const workdoneByMech = new Map();
  for (const jl of (monthJlRows || [])) {
    const nm = mechanics.normalizeMechanic(jl.mechanic);
    if (!nm) continue;
    const mid = mechByNorm.get(nm) || aliasByNorm.get(nm) || null;
    if (!mid) continue;
    const cur = workdoneByMech.get(mid) || { hours: 0, price: 0 };
    cur.hours += Number(jl.hours) || 0;
    cur.price += Number(jl.amount) || 0;
    workdoneByMech.set(mid, cur);
  }

  const beforeStart = !cfg.start_date || date < cfg.start_date;
  const opts = { tolerance: cfg.tolerance_minutes, beforeStart };
  const rows = mechs.map((m) => {
    const mid = Number(m.id);
    const a = attByMech.get(mid) || null;
    const b = byMech.get(mid) || { hours: 0, lines: [] };
    const t = tallyOne(a, b.hours, opts);
    const agg = monthAggByMech.get(mid) || { working_days: 0, present_days: 0, half_days: 0, absent_days: 0, ot_hours: 0, attended_hours: 0 };
    const mw = calcWorkerMonthWages(m, agg);
    const wd = workdoneByMech.get(mid) || { hours: 0, price: 0 };
    const wdHours = r2(wd.hours);
    const wdPrice = r2(wd.price);
    return {
      mechanic_id: mid,
      name: m.name,
      active: Boolean(m.active),
      worker_type: String(m.worker_type || 'labour').toLowerCase(),
      designation: m.designation || null,
      salary_basis: String(m.salary_basis || 'hourly').toLowerCase(),
      monthly_salary: m.monthly_salary != null ? Number(m.monthly_salary) : null,
      daily_rate: m.daily_rate != null ? Number(m.daily_rate) : null,
      ot_rate: m.ot_rate != null ? Number(m.ot_rate) : null,
      hourly_rate: m.hourly_rate != null ? Number(m.hourly_rate) : null,
      attendance: a ? {
        id: Number(a.id),
        status: a.status,
        time_in: a.time_in || null,
        time_out: a.time_out || null,
        break_minutes: Number(a.break_minutes) || 0,
        ot_hours: Number(a.ot_hours) || 0,
        note: a.note || null,
        unbooked_reason: a.unbooked_reason || null,
        recorded_by: a.recorded_by != null ? Number(a.recorded_by) : null,
        updated_at: a.updated_at || null,
      } : null,
      lines: b.lines,
      ...t,
      ...mw,
      month_workdone_hours: wdHours,
      month_workdone_price: wdPrice,
      month_variance: r2(wdPrice - mw.month_total_wages),
      attended_hours: t.worked_hours == null ? 0 : t.worked_hours,
      status: a ? a.status : 'unmarked',
      note: a ? a.note : null,
    };
  });

  const monthSummary = {
    month: ym,
    staff_days: 0,
    staff_ot_hours: 0,
    staff_wages: 0,
    labour_days: 0,
    labour_ot_hours: 0,
    labour_wages: 0,
    labour_workdone_hours: 0,
    labour_workdone_price: 0,
    total_ot_hours: 0,
    total_ot_wages: 0,
    total_wages: 0,
  };
  for (const r of rows) {
    if (r.worker_type === 'staff') {
      monthSummary.staff_days += r.month_working_days;
      monthSummary.staff_ot_hours += r.month_ot_hours;
      monthSummary.staff_wages += r.month_total_wages;
    } else {
      monthSummary.labour_days += r.month_working_days;
      monthSummary.labour_ot_hours += r.month_ot_hours;
      monthSummary.labour_wages += r.month_total_wages;
      monthSummary.labour_workdone_hours += r.month_workdone_hours;
      monthSummary.labour_workdone_price += r.month_workdone_price;
    }
    monthSummary.total_ot_hours += r.month_ot_hours;
    monthSummary.total_ot_wages += r.month_ot_wages;
    monthSummary.total_wages += r.month_total_wages;
  }
  for (const k of Object.keys(monthSummary)) {
    if (k !== 'month') monthSummary[k] = r2(monthSummary[k]);
  }

  const unmatched = [...unmatchedMap.values()].map((u) => ({
    name: u.name,
    hours: r2(u.hours),
    lines: u.lines,
  }));
  const attendanceSummary = {
    total: rows.length,
    present: rows.filter((r) => r.attendance && r.attendance.status === 'present').length,
    half_day: rows.filter((r) => r.attendance && r.attendance.status === 'half_day').length,
    absent_or_off: rows.filter((r) => r.attendance && ['absent', 'leave', 'holiday'].includes(r.attendance.status)).length,
    unmarked: rows.filter((r) => !r.attendance).length,
  };
  const presentOnly = Boolean(optsArg.presentOnly);
  const finalRows = presentOnly
    ? rows.filter((r) => r.attendance && (r.attendance.status === 'present' || r.attendance.status === 'half_day'))
    : rows;

  const counts = {};
  for (const r of finalRows) counts[r.tally] = (counts[r.tally] || 0) + 1;
  const redCount = finalRows.filter((r) => r.red).length;
  const locked = Boolean(signoff && !signoff.unlocked_at);

  const adm = isAdmin(user);
  const permissions = require('../../lib/permissions');
  const canEdit = cfg.enabled && !locked && (adm || permissions.meets(permissions.levelFor(user, 'attendance'), 'add') || hasCap(user, 'attendance.record', 'attendance.edit'));
  const canEditTimes = cfg.enabled && !locked && (
    canEdit
    || permissions.meets(permissions.levelFor(user, 'dailywork'), 'add')
    || hasCap(user, 'dailywork.add', 'dailywork.edit')
  );
  return {
    date,
    today: todayIso(),
    workshop_id: null,
    enabled: cfg.enabled,
    before_start: beforeStart,
    locked,
    present_only: presentOnly,
    attendance_summary: attendanceSummary,
    signoff: signoff ? {
      signed_by: signoff.signed_by_name || (signoff.signed_by != null ? String(signoff.signed_by) : null),
      signed_at: signoff.signed_at || null,
      unlocked_by: signoff.unlocked_by_name || (signoff.unlocked_by != null ? String(signoff.unlocked_by) : null),
      unlocked_at: signoff.unlocked_at || null,
      unlock_reason: signoff.unlock_reason || null,
    } : null,
    settings: cfg,
    can: {
      edit: canEdit,
      edit_times: canEditTimes,
      edit_reason: !cfg.enabled ? 'Attendance is switched off' : locked ? 'The day is signed off' : (canEdit || canEditTimes ? null : 'Read-only'),
      book_rest: cfg.enabled && !locked && (adm || permissions.meets(permissions.levelFor(user, 'dailywork'), 'add') || hasCap(user, 'dailywork.add', 'dailywork.edit')),
      signoff: cfg.enabled && (adm || hasCap(user, 'attendance.signoff')),
      unlock: cfg.enabled && (adm || hasCap(user, 'attendance.unlock')),
      settings: adm || hasCap(user, 'attendance.settings'),
    },
    counts,
    red_count: redCount,
    totals: {
      worked_hours: r2(finalRows.reduce((acc, r) => acc + (r.worked_hours || 0), 0)),
      booked_hours: r2(finalRows.reduce((acc, r) => acc + (r.booked_hours || 0), 0)),
      unmatched_hours: r2(unmatched.reduce((acc, u) => acc + (u.hours || 0), 0)),
    },
    rows: finalRows,
    unmatched,
    unsigned_days: [],
    month_summary: monthSummary,
  };
}

async function attendanceMonth(user, ym) {
  const db = await workshopDb(user);
  const s = db.schema;
  const mechs = await db.all(
    `SELECT id, name FROM ${s}.mechanics WHERE COALESCE(active, TRUE) = TRUE ORDER BY name`
  );
  const attRows = await db.all(
    `SELECT mechanic_id, time_in, time_out, break_minutes, status
       FROM ${s}.mechanic_attendance
      WHERE TO_CHAR(work_date, 'YYYY-MM') = ? AND status IN ('present', 'half_day')`,
    [ym]
  );
  const attMap = new Map();
  for (const r of attRows) {
    const mid = Number(r.mechanic_id);
    const cur = attMap.get(mid) || { days_present: 0, attended_hours: 0 };
    cur.days_present += r.status === 'half_day' ? 0.5 : 1;
    let hrs = r.status === 'half_day' ? 4 : 8;
    if (r.time_in && r.time_out && /^\d{2}:\d{2}/.test(r.time_in) && /^\d{2}:\d{2}/.test(r.time_out)) {
      const [h1, m1] = r.time_in.split(':').map(Number);
      const [h2, m2] = r.time_out.split(':').map(Number);
      const mins = (h2 * 60 + m2) - (h1 * 60 + m1) - (Number(r.break_minutes) || 0);
      if (mins > 0) hrs = mins / 60;
    }
    cur.attended_hours += hrs;
    attMap.set(mid, cur);
  }
  const workRows = await db.all(
    `SELECT mechanic, COALESCE(SUM(hours), 0)::double precision AS booked_hours
       FROM ${s}.job_daily_work
      WHERE TO_CHAR(work_date, 'YYYY-MM') = ?
      GROUP BY mechanic`,
    [ym]
  );
  const workMap = new Map(workRows.map((r) => [String(r.mechanic || '').trim().toLowerCase(), Number(r.booked_hours) || 0]));
  const mechanics = mechs.map((m) => {
    const a = attMap.get(Number(m.id));
    const attended = r2(a ? a.attended_hours : 0);
    const booked = r2(workMap.get(String(m.name || '').trim().toLowerCase()) || 0);
    return {
      mechanic_id: Number(m.id),
      name: m.name,
      days_present: a ? Number(a.days_present) : 0,
      attended_hours: attended,
      booked_hours: booked,
      utilisation: attended > 0 ? r2((booked / attended) * 100) : null,
      red_days: 0,
    };
  });
  return { month: ym, mechanics, days: [] };
}

async function attendanceMonthGrid(user, ym) {
  const db = await workshopDb(user);
  const s = db.schema;
  const safeYm = /^\d{4}-\d{2}$/.test(String(ym || '')) ? String(ym) : todayIso().slice(0, 7);
  const [yNum, mNum] = safeYm.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
  const monthStart = `${safeYm}-01`;
  const monthEnd = `${safeYm}-${String(daysInMonth).padStart(2, '0')}`;

  const mechanics = require('../../lib/mechanics');
  const [mechs, attRows, monthJlRows, aliasRows] = await Promise.all([
    db.all(`
      SELECT m.id, m.name, m.active,
             COALESCE(m.worker_type, 'labour') AS worker_type,
             m.designation,
             COALESCE(m.salary_basis, 'hourly') AS salary_basis,
             m.monthly_salary, m.daily_rate, m.ot_rate,
             (SELECT r.rate FROM ${s}.labour_rates r
               WHERE LOWER(TRIM(r.mechanic)) = LOWER(TRIM(m.name))
                 AND r.effective_from <= ?
               ORDER BY r.effective_from DESC, r.id DESC LIMIT 1) AS hourly_rate
        FROM ${s}.mechanics m
       WHERE m.active = TRUE
          OR m.id IN (SELECT DISTINCT mechanic_id FROM ${s}.mechanic_attendance WHERE work_date >= ? AND work_date <= ?)
       ORDER BY COALESCE(m.worker_type, 'labour') DESC, m.name
    `, [monthEnd, monthStart, monthEnd]),
    db.all(`
      SELECT mechanic_id, CAST(work_date AS TEXT) AS work_date, status, time_in, time_out,
             COALESCE(break_minutes, 0) AS break_minutes,
             COALESCE(ot_hours, 0) AS ot_hours, note
        FROM ${s}.mechanic_attendance
       WHERE work_date >= ? AND work_date <= ?
       ORDER BY work_date, mechanic_id
    `, [monthStart, monthEnd]),
    db.all(`
      SELECT mechanic,
             COALESCE(SUM(hours), 0)::double precision AS hours,
             COALESCE(SUM(amount), 0)::double precision AS amount
        FROM ${s}.job_labour
       WHERE TO_CHAR(work_date, 'YYYY-MM') = ?
       GROUP BY mechanic
    `, [safeYm]),
    db.all(`SELECT raw_norm, mechanic_id FROM ${s}.mechanic_aliases WHERE mechanic_id IS NOT NULL`),
  ]);

  const mechByNorm = new Map();
  for (const m of (mechs || [])) {
    const nm = mechanics.normalizeMechanic(m.name);
    if (nm && !mechByNorm.has(nm)) mechByNorm.set(nm, Number(m.id));
  }
  const aliasByNorm = new Map();
  for (const al of (aliasRows || [])) {
    if (al.raw_norm && al.mechanic_id != null) aliasByNorm.set(String(al.raw_norm), Number(al.mechanic_id));
  }
  const workdoneByMech = new Map();
  for (const jl of (monthJlRows || [])) {
    const nm = mechanics.normalizeMechanic(jl.mechanic);
    if (!nm) continue;
    const mid = mechByNorm.get(nm) || aliasByNorm.get(nm) || null;
    if (!mid) continue;
    const cur = workdoneByMech.get(mid) || { hours: 0, price: 0 };
    cur.hours += Number(jl.hours) || 0;
    cur.price += Number(jl.amount) || 0;
    workdoneByMech.set(mid, cur);
  }

  const daysByMech = new Map();
  const aggByMech = new Map();
  for (const a of (attRows || [])) {
    const mid = Number(a.mechanic_id);
    const dayNum = Number(String(a.work_date || '').slice(8, 10));
    if (dayNum >= 1 && dayNum <= daysInMonth) {
      if (!daysByMech.has(mid)) daysByMech.set(mid, {});
      daysByMech.get(mid)[String(dayNum)] = {
        status: a.status,
        ot_hours: Number(a.ot_hours) || 0,
        note: a.note || null,
      };
    }
    const cur = aggByMech.get(mid) || { working_days: 0, present_days: 0, half_days: 0, absent_days: 0, ot_hours: 0, attended_hours: 0 };
    const st = String(a.status || '').toLowerCase();
    cur.ot_hours += Number(a.ot_hours) || 0;
    if (st === 'present') {
      cur.working_days += 1;
      cur.present_days += 1;
      let hrs = 8;
      if (a.time_in && a.time_out && /^\d{2}:\d{2}/.test(a.time_in) && /^\d{2}:\d{2}/.test(a.time_out)) {
        const [h1, m1] = String(a.time_in).split(':').map(Number);
        const [h2, m2] = String(a.time_out).split(':').map(Number);
        let span = (h2 * 60 + m2) - (h1 * 60 + m1);
        if (span < 0) span += 1440;
        const mins = span - (Number(a.break_minutes) || 0);
        if (mins > 0) hrs = mins / 60;
      }
      cur.attended_hours += hrs;
    } else if (st === 'half_day') {
      cur.working_days += 0.5;
      cur.half_days += 1;
      cur.attended_hours += 4;
    } else if (st === 'holiday' || st === 'leave') {
      cur.working_days += 1;
    } else if (st === 'absent') {
      cur.absent_days += 1;
    }
    aggByMech.set(mid, cur);
  }

  const rows = (mechs || []).map((m) => {
    const mid = Number(m.id);
    const agg = aggByMech.get(mid) || { working_days: 0, present_days: 0, half_days: 0, absent_days: 0, ot_hours: 0, attended_hours: 0 };
    const days = r2(agg.working_days);
    const otHrs = r2(agg.ot_hours);
    const dailyRate = m.daily_rate != null ? Number(m.daily_rate) : 0;
    const monthlySal = m.monthly_salary != null ? Number(m.monthly_salary) : 0;
    const hourlyRate = m.hourly_rate != null ? Number(m.hourly_rate) : 0;
    const otRate = m.ot_rate != null ? Number(m.ot_rate) : 0;
    const basis = String(m.salary_basis || 'hourly').toLowerCase();
    let normalWages = 0;
    if (days > 0) {
      if ((basis === 'daily' || dailyRate > 0) && dailyRate > 0) normalWages = r2(days * dailyRate);
      else if (monthlySal > 0) normalWages = r2(Math.max(0, monthlySal - agg.absent_days * (monthlySal / 30)));
      else if (hourlyRate > 0) normalWages = r2(agg.attended_hours * hourlyRate);
    }
    const otWages = r2(otHrs * otRate);
    const totalWages = r2(normalWages + otWages);
    const wd = workdoneByMech.get(mid) || { hours: 0, price: 0 };
    const wdHours = r2(wd.hours);
    const wdPrice = r2(wd.price);
    return {
      mechanic_id: mid,
      name: m.name,
      active: Boolean(m.active),
      worker_type: String(m.worker_type || 'labour').toLowerCase(),
      designation: m.designation || null,
      salary_basis: basis,
      daily_rate: m.daily_rate != null ? Number(m.daily_rate) : null,
      ot_rate: m.ot_rate != null ? Number(m.ot_rate) : null,
      monthly_salary: m.monthly_salary != null ? Number(m.monthly_salary) : null,
      hourly_rate: m.hourly_rate != null ? Number(m.hourly_rate) : null,
      days: daysByMech.get(mid) || {},
      month_working_days: days,
      month_present_days: r2(agg.present_days),
      month_half_days: agg.half_days,
      month_absent_days: agg.absent_days,
      month_ot_hours: otHrs,
      month_normal_wages: normalWages,
      month_ot_wages: otWages,
      month_total_wages: totalWages,
      month_workdone_hours: wdHours,
      month_workdone_price: wdPrice,
      month_variance: r2(wdPrice - totalWages),
    };
  });

  const monthSummary = {
    month: safeYm,
    staff_days: 0, staff_ot_hours: 0, staff_wages: 0,
    labour_days: 0, labour_ot_hours: 0, labour_wages: 0,
    labour_workdone_hours: 0, labour_workdone_price: 0,
    total_ot_hours: 0, total_ot_wages: 0, total_wages: 0,
  };
  for (const r of rows) {
    if (r.worker_type === 'staff') {
      monthSummary.staff_days += r.month_working_days;
      monthSummary.staff_ot_hours += r.month_ot_hours;
      monthSummary.staff_wages += r.month_total_wages;
    } else {
      monthSummary.labour_days += r.month_working_days;
      monthSummary.labour_ot_hours += r.month_ot_hours;
      monthSummary.labour_wages += r.month_total_wages;
      monthSummary.labour_workdone_hours += r.month_workdone_hours;
      monthSummary.labour_workdone_price += r.month_workdone_price;
    }
    monthSummary.total_ot_hours += r.month_ot_hours;
    monthSummary.total_ot_wages += r.month_ot_wages;
    monthSummary.total_wages += r.month_total_wages;
  }
  for (const k of Object.keys(monthSummary)) {
    if (k !== 'month') monthSummary[k] = r2(monthSummary[k]);
  }

  return {
    month: safeYm,
    days_in_month: daysInMonth,
    today: todayIso(),
    rows,
    month_summary: monthSummary,
  };
}

async function fieldSettings() {
  const rate = Number(await getSetting('field.km_rate', '0')) || 0;
  return { km_rate: rate };
}

async function fieldPlaces() {
  const projects = await coreDb().all(
    `SELECT id, name, 'project' AS kind FROM core.projects ORDER BY name`
  );
  const sites = await coreDb().all(
    `SELECT id, name, 'site' AS kind FROM core.sites ORDER BY name`
  );
  return [...projects, ...sites];
}

async function fieldBoard(user) {
  const db = await workshopDb(user);
  const s = db.schema;
  const [jobs, settings] = await Promise.all([
    db.all(`
      SELECT j.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
             p.name AS project_name, w.name AS workshop_name, w.code AS workshop_code
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
        LEFT JOIN core.workshops w ON w.id = j.workshop_id
       WHERE j.field = TRUE AND ${jobstate.notFinalSql('j')}
       ORDER BY CASE WHEN j.breakdown = TRUE AND j.working_at IS NULL THEN 0 ELSE 1 END,
                j.reported_at DESC NULLS LAST, j.id DESC
    `),
    fieldSettings(),
  ]);
  const down = jobs.filter((j) => j.breakdown && !j.working_at);
  return {
    down: down.length,
    down_count: down.length,
    open_count: jobs.length,
    rows: jobs,
    jobs,
    settings,
  };
}

async function fieldMonth(user, ym) {
  const db = await workshopDb(user);
  const s = db.schema;
  const jobs = await db.all(`
    SELECT j.*, a.code AS asset_code, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE j.field = TRUE
       AND TO_CHAR(COALESCE(j.reported_at, j.created_at), 'YYYY-MM') = ?
     ORDER BY j.id DESC
  `, [ym]);
  return { month: ym, jobs, by_site: [] };
}

async function fieldJob(user, id) {
  const db = await workshopDb(user);
  const s = db.schema;
  return db.get(`SELECT * FROM ${s}.job_cards WHERE id = ?`, [Number(id)]);
}

async function listDailyWork(user, query = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const conds = [];
  const params = [];
  const dateStr = query.date ? String(query.date).slice(0, 10) : todayIso();
  if (query.date) {
    conds.push('w.work_date = ?');
    params.push(dateStr);
  }
  if (query.job_id) {
    conds.push('w.job_id = ?');
    params.push(Number(query.job_id));
  }
  if (query.q && String(query.q).trim()) {
    const like = '%' + String(query.q).trim() + '%';
    conds.push('(a.code ILIKE ? OR a.registration ILIKE ? OR w.mechanic ILIKE ? OR w.description ILIKE ? OR j.job_no ILIKE ?)');
    params.push(like, like, like, like, like);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const [rows, rateCtx] = await Promise.all([
    db.all(`
      SELECT w.id, w.job_id, CAST(w.work_date AS TEXT) AS work_date, w.mechanic, w.description,
             w.hours, w.is_external, w.external_value, w.outside_labour, w.asset_id, w.travel,
             w.service_id, w.work_type, w.created_at,
             sv.service_type, sv.job_no AS service_job_no,
             j.job_no, j.type, j.status,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
             p.name AS project_name
        FROM ${s}.job_daily_work w
        LEFT JOIN ${s}.job_cards j ON j.id = w.job_id
        LEFT JOIN ${s}.service_jobs sv ON sv.id = w.service_id
        LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, sv.asset_id, j.asset_id)
        LEFT JOIN core.projects p ON p.id = j.project_id
       ${where}
       ORDER BY a.code NULLS LAST, w.id
       LIMIT 500
    `, params),
    loadLabourRateContextPg(db, s),
  ]);
  const entries = rows.map((e) => {
    const lab = computeEntryLabour(rateCtx, e);
    return {
      ...e,
      work_date: toIsoDate(e.work_date),
      hours: Number(e.hours || 0),
      external_value: Number(e.external_value || 0),
      outside_labour: e.outside_labour == null ? null : Number(e.outside_labour),
      ...lab,
    };
  });
  const total_hours = r2(entries.reduce((acc, e) => acc + e.hours, 0));
  const total_labour = r2(entries.reduce((acc, e) => acc + Number(e.labour_cost || 0), 0));
  const total_outside_labour = r2(entries.reduce((acc, e) => acc + Number(e.outside_labour || 0), 0));
  const external_value = r2(entries.reduce((acc, e) => acc + e.external_value, 0));
  return {
    date: dateStr,
    count: entries.length,
    total_hours,
    total_labour,
    total_outside_labour,
    external_value,
    entries,
  };
}

async function mechanicsKpi(req) {
  const db = await workshopDb(req.user);
  const s = db.schema;
  const mechanicsLib = require('../../lib/mechanics');

  const monthsRows = await db.all(`
    SELECT DISTINCT TO_CHAR(w.work_date, 'YYYY-MM') AS month
      FROM ${s}.job_daily_work w
     WHERE w.work_date IS NOT NULL
     ORDER BY month DESC
  `);
  const months = monthsRows.map((r) => r.month).filter(Boolean);
  const qFrom = String((req.query && req.query.from) || '').slice(0, 10);
  const qTo = String((req.query && req.query.to) || '').slice(0, 10);
  const isCustomRange = /^\d{4}-\d{2}-\d{2}$/.test(qFrom) && /^\d{4}-\d{2}-\d{2}$/.test(qTo);
  let month = String((req.query && req.query.month) || '').slice(0, 7);
  if (!isCustomRange && !/^\d{4}-\d{2}$/.test(month)) {
    month = months.length ? months[0] : todayIso().slice(0, 7);
  }

  const wsFilterId = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : 0;
  const mechFilterRaw = String((req.query && req.query.mechanic) || '').trim();

  const conds = [];
  const params = [];
  if (isCustomRange) {
    conds.push('w.work_date >= ? AND w.work_date <= ?');
    params.push(qFrom, qTo);
  } else {
    conds.push("TO_CHAR(w.work_date, 'YYYY-MM') = ?");
    params.push(month);
  }
  if (wsFilterId) {
    conds.push('j.workshop_id = ?');
    params.push(wsFilterId);
  }

  const [rows, mechRows, aliasRows, rateRows, workshopsList] = await Promise.all([
    db.all(`
      SELECT w.*, CAST(w.work_date AS TEXT) AS work_date_str,
             j.job_no, j.asset_id AS job_asset_id, j.workshop_id,
             j.outside_estimate::double precision AS job_outside_estimate,
             j.status AS job_status,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
             ws.name AS workshop_name, ws.code AS workshop_code,
             sv.service_type, sv.job_no AS service_job_no
        FROM ${s}.job_daily_work w
        JOIN ${s}.job_cards j ON j.id = w.job_id
        LEFT JOIN ${s}.service_jobs sv ON sv.id = w.service_id
        LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, sv.asset_id, j.asset_id)
        LEFT JOIN core.workshops ws ON ws.id = j.workshop_id
       WHERE ${conds.join(' AND ')}
       ORDER BY w.work_date DESC, w.id DESC
    `, params),
    db.all(`
      SELECT m.id, m.name, m.name_norm, m.status, COALESCE(m.active, TRUE) AS active,
             COALESCE(
               (SELECT mw.workshop_id FROM ${s}.mechanic_workshops mw
                 WHERE mw.mechanic_id = m.id AND mw.from_date <= CURRENT_DATE
                 ORDER BY mw.from_date DESC, mw.id DESC LIMIT 1),
               (SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1),
               1
             ) AS workshop_id
        FROM ${s}.mechanics m
    `),
    db.all(`SELECT raw_norm, mechanic_id FROM ${s}.mechanic_aliases WHERE mechanic_id IS NOT NULL`),
    db.all(`SELECT mechanic, rate::double precision AS rate, CAST(effective_from AS TEXT) AS effective_from, id FROM ${s}.labour_rates ORDER BY effective_from DESC, id DESC`),
    coreDb().all('SELECT id, code, name FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, name'),
  ]);

  const wsById = new Map(workshopsList.map((w) => [Number(w.id), w]));
  const mechById = new Map();
  const mechByNorm = new Map();
  const mechProfiles = new Map();
  const normMech = (str) => String(str || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
  for (const m of mechRows) {
    const wsObj = wsById.get(Number(m.workshop_id)) || {};
    const prof = {
      id: Number(m.id),
      name: m.name,
      status: m.status || 'active',
      active: m.active ? 1 : 0,
      workshop_id: Number(m.workshop_id || 1),
      workshop_name: wsObj.name || null,
      workshop_code: wsObj.code || null,
    };
    mechById.set(prof.id, prof);
    mechByNorm.set(m.name_norm || normMech(m.name), prof.name);
    mechProfiles.set(prof.name, prof);
  }
  for (const al of aliasRows) {
    const prof = mechById.get(Number(al.mechanic_id));
    if (prof && al.raw_norm && !mechByNorm.has(al.raw_norm)) {
      mechByNorm.set(al.raw_norm, prof.name);
    }
  }
  const resolveMech = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    return mechByNorm.get(normMech(trimmed)) || trimmed;
  };

  // Effective-dated labour rates indexed by normalized mechanic name (sorted newest effective_from first)
  const ratesByMech = new Map();
  for (const rr of rateRows) {
    const k = normMech(rr.mechanic);
    if (!k) continue;
    if (!ratesByMech.has(k)) ratesByMech.set(k, []);
    ratesByMech.get(k).push({ rate: Number(rr.rate) || 0, from: String(rr.effective_from || '').slice(0, 10) });
  }
  const currentRate = (canon) => {
    const list = ratesByMech.get(normMech(canon));
    return list && list.length ? list[0].rate : 250;
  };
  const rateOnDate = (canon, workDate) => {
    const list = ratesByMech.get(normMech(canon));
    if (!list || !list.length) return 250;
    const d = String(workDate || '').slice(0, 10);
    for (const item of list) {
      if (!item.from || !d || item.from <= d) return item.rate;
    }
    return list[list.length - 1].rate;
  };

  const mechFilterCanon = mechFilterRaw ? resolveMech(mechFilterRaw) : '';
  const mechMap = new Map();
  const dailyTrendMap = new Map();
  const vehicleMap = new Map();
  const unpricedLines = [];
  const distinctJobs = new Map();
  const distinctVehicles = new Set();
  const distinctServices = new Set();
  let totalServiceHours = 0;
  let totalRepairHours = 0;
  let totalFabricationHours = 0;
  let totalLineHours = 0;
  let totalBookedMechanicHours = 0;
  let totalRegularHours = 0;
  let totalTravelHours = 0;
  let totalInternalCost = 0;
  let totalOutsideCost = 0;
  let externalOutsourceTotal = 0;
  let pricedEntriesCount = 0;
  let unpricedEntriesCount = 0;

  const ensureMechanic = (canonical) => {
    if (!mechMap.has(canonical)) {
      const prof = mechProfiles.get(canonical) || {};
      mechMap.set(canonical, {
        mechanic: canonical,
        status: prof.status || 'active',
        active: prof.active !== undefined ? prof.active : 1,
        workshop_id: prof.workshop_id || null,
        workshop_name: prof.workshop_name || null,
        workshop_code: prof.workshop_code || null,
        current_rate: currentRate(canonical),
        regular_hours: 0,
        travel_hours: 0,
        service_hours: 0,
        repair_hours: 0,
        fabrication_hours: 0,
        total_hours: 0,
        internal_cost: 0,
        outside_cost: 0,
        raw_outside_cost: 0,
        entries_count: 0,
        priced_entries_count: 0,
        unpriced_entries_count: 0,
        solo_entries_count: 0,
        crew_entries_count: 0,
        jobs_set: new Set(),
        vehicles_set: new Set(),
        services_set: new Set(),
      });
    }
    return mechMap.get(canonical);
  };

  for (const w of rows) {
    if (w.is_external) {
      externalOutsourceTotal += Number(w.external_value) || 0;
      continue;
    }
    const splitNames = mechanicsLib.splitMechanics ? mechanicsLib.splitMechanics(w.mechanic) : String(w.mechanic || '').split(/[,/&+]+/).map((x) => x.trim()).filter(Boolean);
    const canonNames = splitNames.length
      ? splitNames.map((n) => resolveMech(n) || n)
      : (w.mechanic ? [resolveMech(w.mechanic) || w.mechanic] : []);
    if (mechFilterCanon && !canonNames.includes(mechFilterCanon)) continue;

    const hrs = Number(w.hours) || 0;
    const isTravel = w.travel === true || w.travel === 'true' || Number(w.travel) === 1;
    const outsideVal = Number(w.outside_labour) || 0;
    const hasOutside = outsideVal > 0;
    const dKey = String(w.work_date_str || w.work_date || '').slice(0, 10);

    totalLineHours += hrs;
    if (hasOutside) pricedEntriesCount++;
    else unpricedEntriesCount++;

    if (w.job_id) distinctJobs.set(Number(w.job_id), Number(w.job_outside_estimate) || 0);
    if (w.job_asset_id) distinctVehicles.add(Number(w.job_asset_id));
    if (w.service_id) distinctServices.add(Number(w.service_id));
    if (w.work_type === 'service') totalServiceHours += hrs;
    else if (w.work_type === 'fabrication') totalFabricationHours += hrs;
    else totalRepairHours += hrs;

    const crewCosts = canonNames.map((canon) => {
      const effRate = rateOnDate(canon, dKey);
      return { canon, effRate, cost: hrs * effRate };
    });
    const lineInternalCost = crewCosts.reduce((sum, c) => sum + c.cost, 0);
    const crewCount = crewCosts.length || 1;

    totalOutsideCost += outsideVal;
    totalInternalCost += lineInternalCost;

    for (const member of crewCosts) {
      const share = lineInternalCost > 0 ? (member.cost / lineInternalCost) : (1 / crewCount);
      const attrOutside = outsideVal * share;
      const m = ensureMechanic(member.canon);
      if (isTravel) { m.travel_hours += hrs; totalTravelHours += hrs; }
      else { m.regular_hours += hrs; totalRegularHours += hrs; }
      if (w.work_type === 'service') {
        m.service_hours += hrs;
        if (w.service_id) m.services_set.add(Number(w.service_id));
      } else if (w.work_type === 'fabrication') {
        m.fabrication_hours += hrs;
      } else {
        m.repair_hours += hrs;
      }
      m.total_hours += hrs;
      totalBookedMechanicHours += hrs;
      m.internal_cost += member.cost;
      m.outside_cost += attrOutside;
      m.raw_outside_cost += outsideVal;
      m.entries_count += 1;
      if (hasOutside) m.priced_entries_count += 1;
      else m.unpriced_entries_count += 1;
      if (crewCount === 1) m.solo_entries_count += 1;
      else m.crew_entries_count += 1;
      if (w.job_id) m.jobs_set.add(Number(w.job_id));
      if (w.job_asset_id) m.vehicles_set.add(Number(w.job_asset_id));
    }

    if (dKey) {
      const dt = dailyTrendMap.get(dKey) || { date: dKey, hours: 0, internal_cost: 0, outside_cost: 0, entries: 0 };
      dt.hours += hrs * crewCount;
      dt.internal_cost += lineInternalCost;
      dt.outside_cost += outsideVal;
      dt.entries += 1;
      dailyTrendMap.set(dKey, dt);
    }

    const vKey = w.job_asset_id ? Number(w.job_asset_id) : 'general';
    const vLabel = [w.asset_reg, w.asset_ec, w.asset_code].filter(Boolean).join(' · ') || 'General Workshop';
    const vb = vehicleMap.get(vKey) || {
      asset_id: w.job_asset_id ? Number(w.job_asset_id) : null,
      asset_code: w.asset_code || (w.job_asset_id ? 'Asset #' + w.job_asset_id : 'General Workshop'),
      asset_reg: w.asset_reg || '',
      asset_ec: w.asset_ec || '',
      vehicle: vLabel,
      hours: 0,
      internal_cost: 0,
      outside_cost: 0,
      entries: 0,
    };
    vb.hours += hrs * crewCount;
    vb.internal_cost += lineInternalCost;
    vb.outside_cost += outsideVal;
    vb.entries += 1;
    vehicleMap.set(vKey, vb);

    if (!hasOutside && unpricedLines.length < 150) {
      unpricedLines.push({
        id: Number(w.id),
        work_date: dKey,
        job_id: Number(w.job_id),
        job_no: w.job_no,
        asset_id: w.job_asset_id ? Number(w.job_asset_id) : null,
        asset_code: w.asset_code || (w.job_asset_id ? 'Asset #' + w.job_asset_id : ''),
        asset_reg: w.asset_reg || '',
        asset_ec: w.asset_ec || '',
        vehicle: vLabel,
        mechanic: canonNames.join(', '),
        description: w.description || '',
        hours: r2(hrs),
        crew_count: crewCount,
        internal_cost: r2(lineInternalCost),
        outside_labour: w.outside_labour != null ? Number(w.outside_labour) : null,
      });
    }
  }

  let attInfo = null;
  if (!isCustomRange) {
    try {
      const cfg = await attendanceSettings();
      if (cfg.enabled) {
        const att = await attendanceMonth(req.user, month);
        attInfo = { enabled: true, from: `${month}-01`, to: `${month}-31` };
        const byNorm = new Map((att.mechanics || []).map((m) => [normMech(m.name), m]));
        for (const m of mechMap.values()) {
          const a = byNorm.get(normMech(m.mechanic));
          if (a) {
            m.attended_hours = a.attended_hours;
            m.booked_hours = a.booked_hours;
            m.utilisation = a.utilisation;
          }
        }
      }
    } catch (_) { /* optional */ }
  }

  const mechanicsScorecard = [...mechMap.values()].map((m) => {
    const intCost = r2(m.internal_cost);
    const outCost = r2(m.outside_cost);
    const netSav = r2(outCost - intCost);
    const totHrs = r2(m.total_hours);
    const roi = intCost > 0 ? r2(outCost / intCost) : 0;
    const effValPerHr = totHrs > 0 ? r2(outCost / totHrs) : 0;
    const netSavPerHr = totHrs > 0 ? r2(netSav / totHrs) : 0;
    const covPct = m.entries_count > 0 ? Math.round((m.priced_entries_count / m.entries_count) * 100) : 0;
    return {
      name: m.mechanic,
      mechanic: m.mechanic,
      status: m.status,
      active: m.active,
      workshop_id: m.workshop_id,
      workshop_name: m.workshop_name,
      workshop_code: m.workshop_code,
      hourly_rate: m.current_rate,
      regular_hours: r2(m.regular_hours),
      travel_hours: r2(m.travel_hours),
      service_hours: r2(m.service_hours),
      repair_hours: r2(m.repair_hours),
      fabrication_hours: r2(m.fabrication_hours),
      services_count: m.services_set.size,
      total_hours: totHrs,
      attended_hours: m.attended_hours !== undefined ? r2(m.attended_hours) : null,
      utilisation: m.utilisation !== undefined ? m.utilisation : null,
      internal_cost: intCost,
      outside_cost: outCost,
      raw_outside_cost: r2(m.raw_outside_cost),
      net_savings: netSav,
      roi_ratio: roi,
      effective_value_per_hr: effValPerHr,
      net_saving_per_hr: netSavPerHr,
      entries_count: m.entries_count,
      priced_entries_count: m.priced_entries_count,
      entries_with_outside_cost: m.priced_entries_count,
      unpriced_entries_count: m.unpriced_entries_count,
      entries_missing_outside_cost: m.unpriced_entries_count,
      coverage_pct: covPct,
      solo_entries_count: m.solo_entries_count,
      crew_entries_count: m.crew_entries_count,
      jobs_count: m.jobs_set.size,
      vehicles_count: m.vehicles_set.size,
    };
  }).sort((a, b) => (b.net_savings - a.net_savings) || (b.total_hours - a.total_hours));

  const jobOutsideEstimateTotal = r2([...distinctJobs.values()].reduce((acc, v) => acc + v, 0));
  const totalEntries = pricedEntriesCount + unpricedEntriesCount;
  const coveragePct = totalEntries > 0 ? Math.round((pricedEntriesCount / totalEntries) * 100) : 0;
  const netSavingsTotal = r2(totalOutsideCost - totalInternalCost);
  const overallRoi = totalInternalCost > 0 ? r2(totalOutsideCost / totalInternalCost) : 0;
  const avgValuePerHr = totalBookedMechanicHours > 0 ? r2(totalOutsideCost / totalBookedMechanicHours) : 0;
  const avgWagePerHr = totalBookedMechanicHours > 0 ? r2(totalInternalCost / totalBookedMechanicHours) : 0;

  const dailyTrend = [...dailyTrendMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      hours: r2(d.hours),
      internal_cost: r2(d.internal_cost),
      outside_cost: r2(d.outside_cost),
      net_savings: r2(d.outside_cost - d.internal_cost),
      entries: d.entries,
    }));

  const topVehicles = [...vehicleMap.values()]
    .map((v) => ({
      ...v,
      hours: r2(v.hours),
      internal_cost: r2(v.internal_cost),
      outside_cost: r2(v.outside_cost),
      net_savings: r2(v.outside_cost - v.internal_cost),
    }))
    .sort((a, b) => b.outside_cost - a.outside_cost || b.hours - a.hours)
    .slice(0, 15);

  const monthLabels = {
    '01': 'January', '02': 'February', '03': 'March', '04': 'April',
    '05': 'May', '06': 'June', '07': 'July', '08': 'August',
    '09': 'September', '10': 'October', '11': 'November', '12': 'December',
  };
  const fmtMonth = (m) => {
    const [y, mm] = String(m || '').split('-');
    return `${monthLabels[mm] || mm} ${y || ''}`.trim();
  };

  return {
    mode: isCustomRange ? 'range' : 'month',
    month: isCustomRange ? null : month,
    from: isCustomRange ? qFrom : `${month}-01`,
    to: isCustomRange ? qTo : `${month}-31`,
    period_label: isCustomRange ? `${qFrom} to ${qTo}` : fmtMonth(month),
    available_months: months.map((m) => ({ month: m, label: fmtMonth(m) })),
    workshops: workshopsList,
    period: {
      mode: isCustomRange ? 'range' : 'month',
      month: isCustomRange ? null : month,
      month_label: isCustomRange ? `${qFrom} to ${qTo}` : fmtMonth(month),
      from: isCustomRange ? qFrom : `${month}-01`,
      to: isCustomRange ? qTo : `${month}-31`,
      available_months: months.map((m) => ({ month: m, label: fmtMonth(m) })),
      workshops: workshopsList,
      attendance: attInfo,
    },
    summary: {
      mechanics_count: mechanicsScorecard.length,
      entries_count: totalEntries,
      priced_entries_count: pricedEntriesCount,
      entries_with_outside_cost: pricedEntriesCount,
      unpriced_entries_count: unpricedEntriesCount,
      entries_missing_outside_cost: unpricedEntriesCount,
      coverage_pct: coveragePct,
      total_line_hours: r2(totalLineHours),
      total_mechanic_hours: r2(totalBookedMechanicHours),
      total_hours: r2(totalBookedMechanicHours),
      regular_hours: r2(totalRegularHours),
      travel_hours: r2(totalTravelHours),
      service_hours: r2(totalServiceHours),
      repair_hours: r2(totalRepairHours),
      fabrication_hours: r2(totalFabricationHours),
      distinct_services_count: distinctServices.size,
      total_internal_cost: r2(totalInternalCost),
      internal_cost: r2(totalInternalCost),
      total_outside_cost: r2(totalOutsideCost),
      outside_cost: r2(totalOutsideCost),
      job_outside_estimate_total: jobOutsideEstimateTotal,
      external_outsource_total: r2(externalOutsourceTotal),
      net_savings: netSavingsTotal,
      roi_ratio: overallRoi,
      avg_value_per_hr: avgValuePerHr,
      effective_value_per_hr: avgValuePerHr,
      avg_wage_per_hr: avgWagePerHr,
      avg_hourly_cost: avgWagePerHr,
      distinct_jobs_count: distinctJobs.size,
      distinct_vehicles_count: distinctVehicles.size,
    },
    mechanics: mechanicsScorecard,
    unpriced_lines: unpricedLines,
    daily_trend: dailyTrend,
    top_vehicles: topVehicles,
  };
}

async function listWorkshops(user) {
  const workshops = await coreDb().all(
    'SELECT * FROM core.workshops ORDER BY COALESCE(active, TRUE) DESC, COALESCE(is_default, FALSE) DESC, name'
  );
  const activeCount = workshops.filter((w) => w.active !== false).length;
  const stores = await coreDb().all(
    'SELECT * FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'
  );
  const sepVal = await getSetting('workshops_separate', '0');
  const separate = String(sepVal) === '1';
  const defaultWs = workshops.find((w) => w.is_default) || workshops[0] || null;
  const mine = (user && (user.activeWorkshopId || user.workshop_id)) || (defaultWs ? Number(defaultWs.id) : null);
  return {
    workshops,
    multi: activeCount > 1,
    default_id: defaultWs ? Number(defaultWs.id) : null,
    mine,
    separate,
    separate_in_force: separate && activeCount > 1,
    sees_all: true,
    stores,
    stores_multi: stores.length > 1,
    store_of: Object.fromEntries(workshops.map((w) => [w.id, w.uses_store || (w.own_store ? Number(w.id) : null) || stores.find((st) => Number(st.workshop_id) === Number(w.id))?.id || null])),
  };
}

async function createWorkshop(_user, body = {}) {
  const code = String(body.code || '').trim().slice(0, 10).toUpperCase();
  const name = String(body.name || '').trim().slice(0, 80);
  const place = body.place != null ? String(body.place).trim().slice(0, 80) || null : null;
  if (!/^[A-Z0-9-]{1,10}$/.test(code)) {
    throw Object.assign(new Error('Give a short code: letters and numbers, up to 10 (e.g. MTR).'), { status: 400 });
  }
  if (name.length < 3) {
    throw Object.assign(new Error('Give the workshop a name.'), { status: 400 });
  }
  const dup = await coreDb().get(
    'SELECT id FROM core.workshops WHERE code = ? OR LOWER(name) = LOWER(?) LIMIT 1',
    [code, name]
  );
  if (dup) throw Object.assign(new Error('A workshop with that code or name already exists.'), { status: 409 });
  const ownStore = body.own_store === true || body.own_store === 'true' || body.own_store === 1 || Boolean(body.store_opened);
  const storeOpened = ownStore ? (body.store_opened ? String(body.store_opened).slice(0, 10) : todayIso()) : null;
  const created = await coreDb().get(
    `INSERT INTO core.workshops (code, name, place, is_default, active, own_store, store_opened, created_at)
     VALUES (?, ?, ?, FALSE, TRUE, ?, ?, CURRENT_TIMESTAMP)
     RETURNING *`,
    [code, name, place, ownStore, storeOpened]
  );
  return created;
}

async function updateWorkshop(_user, id, body = {}) {
  const wid = Number(id);
  const existing = await coreDb().get('SELECT * FROM core.workshops WHERE id = ?', [wid]);
  if (!existing) return null;
  const sets = [];
  const params = [];
  if (body.code !== undefined) {
    const code = String(body.code || '').trim().slice(0, 10).toUpperCase();
    if (!/^[A-Z0-9-]{1,10}$/.test(code)) throw Object.assign(new Error('Invalid workshop code.'), { status: 400 });
    const dup = await coreDb().get('SELECT id FROM core.workshops WHERE code = ? AND id <> ? LIMIT 1', [code, wid]);
    if (dup) throw Object.assign(new Error('A workshop with that code already exists.'), { status: 409 });
    sets.push('code = ?'); params.push(code);
  }
  if (body.name !== undefined) {
    const name = String(body.name || '').trim().slice(0, 80);
    if (name.length < 3) throw Object.assign(new Error('Give the workshop a name.'), { status: 400 });
    const dup = await coreDb().get('SELECT id FROM core.workshops WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1', [name, wid]);
    if (dup) throw Object.assign(new Error('A workshop with that name already exists.'), { status: 409 });
    sets.push('name = ?'); params.push(name);
  }
  if (body.place !== undefined) {
    sets.push('place = ?'); params.push(body.place != null ? String(body.place).trim().slice(0, 80) || null : null);
  }
  if (body.active !== undefined) {
    const active = Boolean(body.active);
    if (!active && existing.is_default) throw Object.assign(new Error('The default workshop cannot be retired.'), { status: 400 });
    sets.push('active = ?'); params.push(active);
  }
  if (sets.length) {
    await coreDb().run(`UPDATE core.workshops SET ${sets.join(', ')} WHERE id = ?`, [...params, wid]);
  }
  return coreDb().get('SELECT * FROM core.workshops WHERE id = ?', [wid]);
}

async function setWorkshopStore(_user, id, body = {}) {
  const wid = Number(id);
  const existing = await coreDb().get('SELECT * FROM core.workshops WHERE id = ?', [wid]);
  if (!existing) throw Object.assign(new Error('No such workshop'), { status: 404 });
  const own = body.own !== undefined ? Boolean(body.own) : Boolean(existing.own_store);
  const uses = own ? wid : (body.uses ? Number(body.uses) : null);
  const opened = own ? (body.opened ? String(body.opened).slice(0, 10) : (existing.store_opened || todayIso())) : null;
  await coreDb().run(
    'UPDATE core.workshops SET own_store = ?, uses_store = ?, store_opened = ? WHERE id = ?',
    [own, uses, opened, wid]
  );
  return coreDb().get('SELECT * FROM core.workshops WHERE id = ?', [wid]);
}

async function setWorkshopsSeparate(_user, on) {
  const flag = Boolean(on);
  await coreDb().run(
    `INSERT INTO core.settings (key, value) VALUES ('workshops_separate', ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [flag ? '1' : '0']
  );
  const cnt = await coreDb().get('SELECT COUNT(*)::int AS n FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE');
  return { separate: flag, separate_in_force: flag && Number(cnt?.n || 0) > 1 };
}

async function moveWorkshopMechanic(user, mechanicId, workshopId, fromDate, note) {
  const db = await workshopDb(user);
  const s = db.schema;
  const mid = Number(mechanicId);
  const wid = Number(workshopId);
  const mech = await db.get(`SELECT id, name FROM ${s}.mechanics WHERE id = ?`, [mid]);
  if (!mech) throw Object.assign(new Error('Mechanic not found'), { status: 404 });
  const ws = await coreDb().get('SELECT id, name FROM core.workshops WHERE id = ?', [wid]);
  if (!ws) throw Object.assign(new Error('Workshop not found'), { status: 404 });
  const dt = /^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || '')) ? String(fromDate).slice(0, 10) : todayIso();
  const row = await db.get(
    `INSERT INTO ${s}.mechanic_workshops (mechanic_id, workshop_id, from_date, set_by, set_at, note)
     VALUES (?, ?, ?, ?, ?, ?)
     RETURNING *`,
    [mid, wid, dt, user ? user.id : null, new Date().toISOString(), note != null ? String(note).trim().slice(0, 200) || null : null]
  );
  return { ok: true, move: row, mechanic_id: mid, workshop_id: wid, from_date: dt };
}

async function saveAttendanceSettings(body = {}) {
  const cur = await attendanceSettings();
  const next = {
    enabled: body.enabled !== undefined ? Boolean(body.enabled) : cur.enabled,
    start_date: body.start_date && /^\d{4}-\d{2}-\d{2}$/.test(String(body.start_date)) ? String(body.start_date).slice(0, 10) : cur.start_date,
    shift_start: body.shift_start && /^\d{2}:\d{2}/.test(String(body.shift_start)) ? String(body.shift_start).slice(0, 5) : cur.shift_start,
    shift_end: body.shift_end && /^\d{2}:\d{2}/.test(String(body.shift_end)) ? String(body.shift_end).slice(0, 5) : cur.shift_end,
    break_minutes: body.break_minutes !== undefined && Number.isFinite(Number(body.break_minutes)) ? Math.max(0, Number(body.break_minutes)) : cur.break_minutes,
    tolerance_minutes: body.tolerance_minutes !== undefined && Number.isFinite(Number(body.tolerance_minutes)) ? Math.max(0, Number(body.tolerance_minutes)) : cur.tolerance_minutes,
  };
  const pairs = [
    ['attendance.enabled', next.enabled ? '1' : '0'],
    ['attendance.start_date', next.start_date],
    ['attendance.shift_start', next.shift_start],
    ['attendance.shift_end', next.shift_end],
    ['attendance.break_minutes', String(next.break_minutes)],
    ['attendance.tolerance_minutes', String(next.tolerance_minutes)],
  ];
  for (const [k, v] of pairs) {
    await coreDb().run(
      `INSERT INTO core.settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [k, v]
    );
  }
  return attendanceSettings();
}

async function saveAttendanceDay(user, date, rows = []) {
  const cfg = await attendanceSettings();
  if (!cfg.enabled) throw Object.assign(new Error('Attendance is switched off'), { status: 409 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    throw Object.assign(new Error('A valid date (YYYY-MM-DD) is required'), { status: 400 });
  }
  const db = await workshopDb(user);
  const s = db.schema;
  const locked = await db.get(
    `SELECT id FROM ${s}.workday_signoffs WHERE work_date = ? AND unlocked_at IS NULL LIMIT 1`,
    [date]
  );
  if (locked) throw Object.assign(new Error(`Day ${date} is signed off and locked`), { status: 409 });
  const list = Array.isArray(rows) ? rows : [];
  const OFF = new Set(['absent', 'leave', 'holiday']);
  let saved = 0;
  for (const r of list) {
    const mid = Number(r && r.mechanic_id);
    if (!mid) continue;
    if (r.clear || r.status === '') {
      await db.run(`DELETE FROM ${s}.mechanic_attendance WHERE mechanic_id = ? AND work_date = ?`, [mid, date]);
      saved++;
      continue;
    }
    const status = String(r.status || 'present').trim().toLowerCase();
    const isOff = OFF.has(status);
    const hasTimeIn = r.time_in !== undefined;
    const hasTimeOut = r.time_out !== undefined;
    const hasBreak = r.break_minutes !== undefined;
    const timeIn = isOff ? null : (hasTimeIn ? (String(r.time_in || '').trim() ? String(r.time_in).slice(0, 5) : null) : null);
    const timeOut = isOff ? null : (hasTimeOut ? (String(r.time_out || '').trim() ? String(r.time_out).slice(0, 5) : null) : null);
    const breakMins = isOff ? 0 : (hasBreak && r.break_minutes !== '' && Number.isFinite(Number(r.break_minutes)) ? Number(r.break_minutes) : 0);
    const otHours = isOff ? 0 : (r.ot_hours != null && r.ot_hours !== '' && Number.isFinite(Number(r.ot_hours)) ? Math.max(0, r2(r.ot_hours)) : 0);
    const note = r.note != null ? String(r.note).trim().slice(0, 300) || null : null;
    const unbookedReason = r.unbooked_reason != null ? String(r.unbooked_reason).trim().slice(0, 300) || null : null;
    await db.run(
      `INSERT INTO ${s}.mechanic_attendance
         (mechanic_id, work_date, time_in, time_out, break_minutes, ot_hours, status, note, unbooked_reason, recorded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT (mechanic_id, work_date) DO UPDATE SET
         time_in = CASE WHEN ? THEN NULL WHEN ? THEN EXCLUDED.time_in ELSE ${s}.mechanic_attendance.time_in END,
         time_out = CASE WHEN ? THEN NULL WHEN ? THEN EXCLUDED.time_out ELSE ${s}.mechanic_attendance.time_out END,
         break_minutes = CASE WHEN ? THEN 0 WHEN ? THEN EXCLUDED.break_minutes ELSE ${s}.mechanic_attendance.break_minutes END,
         ot_hours = EXCLUDED.ot_hours,
         status = EXCLUDED.status,
         note = EXCLUDED.note,
         unbooked_reason = COALESCE(EXCLUDED.unbooked_reason, ${s}.mechanic_attendance.unbooked_reason),
         recorded_by = EXCLUDED.recorded_by,
         updated_at = CURRENT_TIMESTAMP`,
      [mid, date, timeIn, timeOut, breakMins, otHours, status, note, unbookedReason, user ? user.id : null,
        isOff, hasTimeIn, isOff, hasTimeOut, isOff, hasBreak]
    );
    saved++;
  }
  const day = await attendanceDay(user, date);
  return { saved, day };
}

/**
 * Daily Work In/Out Times Saver (for Daily Work clerks / Workshop Supervisors).
 * Updates ONLY time_in, time_out, break_minutes, and note for Labour/Mechanics
 * already marked 'present' or 'half_day' in Attendance. Never changes Present/Absent
 * status, OT hours, or Staff records.
 */
async function saveAttendanceTimesDay(user, date, rows = []) {
  const cfg = await attendanceSettings();
  if (!cfg.enabled) throw Object.assign(new Error('Attendance is switched off'), { status: 409 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    throw Object.assign(new Error('A valid date (YYYY-MM-DD) is required'), { status: 400 });
  }
  const db = await workshopDb(user);
  const s = db.schema;
  const locked = await db.get(
    `SELECT id FROM ${s}.workday_signoffs WHERE work_date = ? AND unlocked_at IS NULL LIMIT 1`,
    [date]
  );
  if (locked) throw Object.assign(new Error(`Day ${date} is signed off and locked`), { status: 409 });

  const list = Array.isArray(rows) ? rows : [];
  let saved = 0;
  for (const r of list) {
    const mid = Number(r && r.mechanic_id);
    if (!mid) continue;
    const existing = await db.get(
      `SELECT ma.id, ma.status, COALESCE(m.worker_type, 'labour') AS worker_type
         FROM ${s}.mechanic_attendance ma
         JOIN ${s}.mechanics m ON m.id = ma.mechanic_id
        WHERE ma.mechanic_id = ? AND ma.work_date = ?`,
      [mid, date]
    );
    if (!existing) continue;
    if (String(existing.worker_type || 'labour').toLowerCase() !== 'labour') continue;
    if (!['present', 'half_day'].includes(String(existing.status || '').toLowerCase())) continue;

    const timeIn = r.time_in && String(r.time_in).trim() ? String(r.time_in).trim().slice(0, 5) : null;
    const timeOut = r.time_out && String(r.time_out).trim() ? String(r.time_out).trim().slice(0, 5) : null;
    const breakMins = (r.break_minutes !== undefined && r.break_minutes !== '' && Number.isFinite(Number(r.break_minutes)))
      ? Math.max(0, Math.min(480, Math.round(Number(r.break_minutes))))
      : 0;
    const note = r.note != null ? (String(r.note).trim().slice(0, 300) || null) : null;
    const unbookedReason = r.unbooked_reason != null ? (String(r.unbooked_reason).trim().slice(0, 300) || null) : null;

    await db.run(
      `UPDATE ${s}.mechanic_attendance
          SET time_in = ?,
              time_out = ?,
              break_minutes = ?,
              note = COALESCE(?, note),
              unbooked_reason = COALESCE(?, unbooked_reason),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [timeIn, timeOut, breakMins, note, unbookedReason, existing.id]
    );
    saved++;
  }
  const day = await attendanceDay(user, date, { workerType: 'labour', presentOnly: true });
  return { saved, day };
}

async function signoffAttendanceDay(user, date, wsId = 0) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    throw Object.assign(new Error('A valid date (YYYY-MM-DD) is required'), { status: 400 });
  }
  const db = await workshopDb(user);
  const s = db.schema;
  const ws = Number(wsId) || 0;
  await db.run(
    `INSERT INTO ${s}.workday_signoffs (work_date, workshop_id, signed_by, signed_at, unlocked_by, unlocked_at, unlock_reason)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP, NULL, NULL, NULL)
     ON CONFLICT (work_date, workshop_id) DO UPDATE SET
       signed_by = EXCLUDED.signed_by,
       signed_at = CURRENT_TIMESTAMP,
       unlocked_by = NULL,
       unlocked_at = NULL,
       unlock_reason = NULL`,
    [date, ws, user ? user.id : null]
  );
  return attendanceDay(user, date);
}

async function unlockAttendanceDay(user, date, reason, wsId = 0) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
    throw Object.assign(new Error('A valid date (YYYY-MM-DD) is required'), { status: 400 });
  }
  const rsn = String(reason || '').trim();
  if (!rsn) throw Object.assign(new Error('A reason is required to unlock a signed-off day'), { status: 400 });
  const db = await workshopDb(user);
  const s = db.schema;
  const ws = Number(wsId) || 0;
  await db.run(
    `UPDATE ${s}.workday_signoffs
        SET unlocked_by = ?, unlocked_at = ?, unlock_reason = ?
      WHERE work_date = ? AND workshop_id = ? AND unlocked_at IS NULL`,
    [user ? user.id : null, new Date().toISOString(), rsn, date, ws]
  );
  return attendanceDay(user, date);
}

async function bookRestAttendanceDay(user, date, mechanicId, description) {
  const day = await attendanceDay(user, date);
  if (!day.enabled) throw Object.assign(new Error('Attendance is switched off'), { status: 409 });
  if (day.locked) throw Object.assign(new Error('The day is signed off'), { status: 409 });
  const row = (day.rows || []).find((r) => Number(r.mechanic_id) === Number(mechanicId));
  if (!row) throw Object.assign(new Error('Mechanic not found'), { status: 404 });
  if (row.tally !== 'unbooked' || !(row.diff_hours > 0)) {
    throw Object.assign(new Error(`${row.name} has no unbooked hours on ${date}`), { status: 409 });
  }
  const created = await createDailyWork(user, {
    work_date: date,
    mechanic: row.name,
    hours: row.diff_hours,
    description: String(description || '').trim() || 'Unbooked time (from attendance)',
  });
  const nextDay = await attendanceDay(user, date);
  return { id: Number(created.id), job_no: 'GENERAL-WS', hours: row.diff_hours, day: nextDay };
}

async function saveFieldSettings(_user, body = {}) {
  const rate = Number(body.km_rate);
  if (!Number.isFinite(rate) || rate < 0) {
    throw Object.assign(new Error('km_rate must be a non-negative number'), { status: 400 });
  }
  await coreDb().run(
    `INSERT INTO core.settings (key, value) VALUES ('field.km_rate', ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [String(rate)]
  );
  return { km_rate: rate };
}

async function reportFieldBreakdown(user, body = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const assetId = body.asset_id ? Number(body.asset_id) : null;
  if (!assetId) throw Object.assign(new Error('asset_id is required'), { status: 400 });
  const asset = await coreDb().get('SELECT * FROM core.assets WHERE id = ?', [assetId]);
  if (!asset) throw Object.assign(new Error('Unknown vehicle'), { status: 400 });
  const desc = String(body.description || '').trim();
  if (!desc) throw Object.assign(new Error('Description is required'), { status: 400 });
  const wsId = Number(body.workshop_id || (user && (user.activeWorkshopId || user.workshop_id)) || 1);
  const now = new Date();
  const yr = now.getFullYear();
  const mo = now.getMonth() + 1;
  const maxRow = await db.get(
    `SELECT COALESCE(MAX(id), 0)::int AS m FROM ${s}.job_cards`
  );
  const jobNo = `${yr}/${mo}/R/BD-${Number(maxRow?.m || 0) + 1}`;
  const settings = await fieldSettings();
  const job = await db.get(
    `INSERT INTO ${s}.job_cards
       (job_no, asset_id, project_id, type, severity, description, status, requested_by, requested_by_user,
        requested_at, workshop_id, field, breakdown, field_place, field_location, reported_at, field_km_rate, updated_at)
     VALUES (?, ?, ?, 'repair', ?, ?, 'IN_WORKSHOP', ?, ?, NOW(), ?, TRUE, TRUE, ?, ?, NOW(), ?, NOW())
     RETURNING *`,
    [
      jobNo,
      assetId,
      body.project_id ? Number(body.project_id) : (asset.current_project_id || asset.home_project_id || null),
      body.severity === 'minor' ? 'minor' : 'major',
      desc.slice(0, 500),
      (user && (user.fullName || user.full_name || user.username)) || 'user',
      user ? user.id : null,
      wsId,
      body.field_place || null,
      body.field_location || null,
      Number(settings.km_rate || 0),
    ]
  );
  await coreDb().run(`UPDATE core.assets SET status = 'under_repair' WHERE id = ? AND status <> 'decommissioned'`, [assetId]);
  return job;
}

async function updateFieldJob(user, id, body = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const jid = Number(id);
  const existing = await db.get(`SELECT * FROM ${s}.job_cards WHERE id = ?`, [jid]);
  if (!existing) throw Object.assign(new Error('Job not found'), { status: 404 });
  const sets = [];
  const params = [];
  const allowed = {
    field: (v) => Boolean(v),
    breakdown: (v) => Boolean(v),
    field_place: (v) => (v == null ? null : String(v).trim() || null),
    field_location: (v) => (v == null ? null : String(v).trim() || null),
    field_km: (v) => (v == null || v === '' ? null : Number(v)),
    field_km_rate: (v) => (v == null || v === '' ? null : Number(v)),
    reported_at: (v) => (v ? String(v) : null),
    arrived_at: (v) => (v ? String(v) : null),
    working_at: (v) => (v ? String(v) : null),
  };
  for (const [k, norm] of Object.entries(allowed)) {
    if (body[k] !== undefined) {
      sets.push(`${k} = ?`);
      params.push(norm(body[k]));
    }
  }
  if (sets.length) {
    sets.push('updated_at = NOW()');
    await db.run(`UPDATE ${s}.job_cards SET ${sets.join(', ')} WHERE id = ?`, [...params, jid]);
    if (body.field !== undefined || body.field_km !== undefined || body.field_km_rate !== undefined) {
      await CanonicalCostingService.syncJobCost(db, s, jid);
    }
  }
  return db.get(`SELECT * FROM ${s}.job_cards WHERE id = ?`, [jid]);
}

async function stampFieldJob(user, id, step) {
  const db = await workshopDb(user);
  const s = db.schema;
  const jid = Number(id);
  const existing = await db.get(`SELECT * FROM ${s}.job_cards WHERE id = ?`, [jid]);
  if (!existing) throw Object.assign(new Error('Job not found'), { status: 404 });
  const col = step === 'arrived' ? 'arrived_at' : 'working_at';
  await db.run(
    `UPDATE ${s}.job_cards SET ${col} = NOW(), field = TRUE, updated_at = NOW() WHERE id = ?`,
    [jid]
  );
  return db.get(`SELECT * FROM ${s}.job_cards WHERE id = ?`, [jid]);
}

const JOB_MATCH_SLACK_DAYS = 45;

/** Variadic adapter bridge so shared async helpers (jobstate.checkAddAsync) work against operationsRepo db/tx. */
function makeCheckAddRepo(db, schema) {
  const qualify = (sql) => sql
    .replace(/\bFROM\s+job_cards\b/gi, `FROM ${schema}.job_cards`)
    .replace(/\bJOIN\s+workshops\b/gi, 'JOIN core.workshops')
    .replace(/\bFROM\s+role_capabilities\b/gi, 'FROM core.role_capabilities')
    .replace(/\bFROM\s+settings\b/gi, 'FROM core.settings')
    .replace(/\bFROM\s+workshops\b/gi, 'FROM core.workshops');
  const queryFn = (method) => (sql, ...params) => {
    const q = qualify(sql);
    if (/\bcore\.(settings|role_capabilities|workshops)\b/.test(q) && !q.includes(`${schema}.`)) {
      return coreDb()[method](q, params);
    }
    return db[method](q, params);
  };
  return {
    client: 'postgres',
    get: queryFn('get'),
    all: queryFn('all'),
  };
}

/** Throw 423 Locked when attendance is enabled and any work date is signed off. */
async function assertDailyWorkDaysOpenPg(db, dates, wsId = null) {
  const cfg = await attendanceSettings();
  if (!cfg.enabled) return;
  const s = db.schema;
  const cleanDates = [...new Set((dates || []).filter(Boolean).map((d) => String(d).slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  if (!cleanDates.length) return;
  const lockWs = wsId && (await scope.enabledAsync()) ? Number(wsId) : null;
  for (const d of cleanDates) {
    try {
      const rows = lockWs
        ? await db.all(
            `SELECT signed_at, unlocked_at FROM ${s}.workday_signoffs WHERE work_date = ?::date AND workshop_id IN (0, ?)`,
            [d, lockWs]
          )
        : await db.all(
            `SELECT signed_at, unlocked_at FROM ${s}.workday_signoffs WHERE work_date = ?::date`,
            [d]
          );
      if ((rows || []).some((r) => r.signed_at && !r.unlocked_at)) {
        throw Object.assign(
          new Error(`${d} is signed off, so its attendance and daily work are locked. Ask a manager to unlock the day.`),
          { status: 423, data: { error: `${d} is signed off, so its attendance and daily work are locked. Ask a manager to unlock the day.`, locked_date: d } }
        );
      }
    } catch (err) {
      rethrowIfPgSqlError(err);
      throw err;
    }
  }
}

/** Enforce attendance lock, fabrication access, workshop scope, and closed/partial-closed rules for a job card. */
async function assertDailyWorkAllowedPg(db, jobId, user, dates = [], { allowAutoContainer = false } = {}) {
  const s = db.schema;
  const card = jobId
    ? await db.get(
        `SELECT id, job_no, status, asset_id, partial_closed_at, workshop_id, type, legacy_ref
           FROM ${s}.job_cards WHERE id = ?`,
        [Number(jobId)]
      )
    : null;
  await assertDailyWorkDaysOpenPg(db, dates, card && card.workshop_id);
  if (!card) return null;
  if (card.type === 'fabrication' && !isAdmin(user) && !hasCap(user, 'fabrication.view', 'fabrication.issue_target')) {
    throw Object.assign(new Error('Job not found'), { status: 404 });
  }
  if (!(await scope.mayReachAsync(user, card.workshop_id))) {
    const w = card.workshop_id ? await workshops.byIdAsync(card.workshop_id) : null;
    throw Object.assign(new Error(`This job card belongs to ${w ? w.name : 'another workshop'}.`), { status: 403 });
  }
  if (allowAutoContainer && card.legacy_ref === 'auto-container-labour') {
    return card;
  }
  const g = await jobstate.checkAddAsync(makeCheckAddRepo(db, s), card, 'daily_work', { user, dates });
  if (!g.ok) {
    throw Object.assign(new Error((g.body && g.body.error) || 'Daily work cannot be modified on this job card'), { status: g.status || 403, data: g.body });
  }
  return card;
}

async function generalWorkshopJobPg(db, s, workshopId = null) {
  const defId = await workshops.defaultIdAsync();
  const ref = !workshopId || Number(workshopId) === Number(defId)
    ? workshops.GENERAL_REF
    : `${workshops.GENERAL_REF}:${Number(workshopId)}`;
  const existing = await db.get(`SELECT id FROM ${s}.job_cards WHERE legacy_ref = ? ORDER BY id LIMIT 1`, [ref]);
  if (existing) return Number(existing.id);
  const w = ref === workshops.GENERAL_REF ? null : await workshops.byIdAsync(workshopId);
  const created = await db.get(
    `INSERT INTO ${s}.job_cards
       (job_no, type, description, status, requested_by, requested_at, is_historical, synthesized_no, legacy_ref, workshop_id, updated_at)
     VALUES (?, 'repair', 'General workshop daily work (not vehicle-specific)', 'REQUESTED', 'system', CURRENT_DATE, FALSE, 1, ?, ?, NOW())
     RETURNING id`,
    [w ? `GENERAL-WS-${w.code}` : 'GENERAL-WS', ref, w ? Number(w.id) : (defId || 1)]
  );
  return Number(created.id);
}

async function nextAutoJobNoPg(db, s, workDate) {
  const [y, m] = workDate.split('-');
  const prefix = `${Number(y)}/${Number(m)}/R/G`;
  const rows = await db.all(`SELECT job_no FROM ${s}.job_cards WHERE job_no LIKE ?`, [`${prefix}%`]);
  let max = 0;
  for (const r of rows || []) {
    const n = parseInt(String(r.job_no || '').slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return prefix + (max + 1);
}

async function assetLabelPg(assetId, fallback) {
  const a = assetId ? await coreDb().get('SELECT code, registration, ec_code FROM core.assets WHERE id = ?', [Number(assetId)]) : null;
  if (!a) return fallback || (`asset ${assetId}`);
  const reg = a.registration;
  const code = a.ec_code || a.code;
  if (reg && code && reg !== code) return `${reg} (${code})`;
  return reg || code || fallback || (`asset ${assetId}`);
}

async function resolveProjectForAssetPg(assetId, workDate) {
  if (!assetId) return { project_id: null, project_id_source: null };
  const aid = Number(assetId);
  const assign = await coreDb().get(
    `SELECT project_id FROM core.fleet_asset_assignments
      WHERE asset_id = ?
        AND substr(CAST(start_date AS TEXT), 1, 10) <= ?
        AND (end_date IS NULL OR substr(CAST(end_date AS TEXT), 1, 10) >= ?)
      ORDER BY start_date DESC, id DESC LIMIT 1`,
    [aid, workDate, workDate]
  ).catch(() => null);
  if (assign && assign.project_id) {
    return { project_id: Number(assign.project_id), project_id_source: 'assignment_history' };
  }
  const asset = await coreDb().get('SELECT current_project_id, home_project_id FROM core.assets WHERE id = ?', [aid]);
  const pid = asset ? (asset.current_project_id || asset.home_project_id || null) : null;
  return { project_id: pid ? Number(pid) : null, project_id_source: pid ? 'asset_current' : null };
}

async function jobForEntryPg(db, s, assetId, workDate) {
  const rows = await db.all(
    `SELECT id, job_no, requested_at, completed_at, closed_at, partial_closed_at, status
       FROM ${s}.job_cards WHERE asset_id = ?`,
    [Number(assetId)]
  );
  const jobs = (rows || []).filter((j) => !(j.status === jobstate.PARTIAL && workDate > jobstate.partialDay(j)));
  if (!jobs.length) return null;
  const day = (v) => toIsoDate(v) || '';
  const isOpen = (j) => jobstate.isOpen(j.status);
  const today = todayIso();
  const span = (j) => {
    const start = day(j.requested_at);
    const end = isOpen(j) ? today : (day(j.closed_at) || day(j.partial_closed_at) || day(j.completed_at) || start);
    return [start, end < start ? start : end];
  };
  const gap = (j) => {
    const [start, end] = span(j);
    if (!start || !end) return Infinity;
    if (workDate >= start && workDate <= end) return 0;
    return Math.min(Math.abs(new Date(workDate) - new Date(start)), Math.abs(new Date(workDate) - new Date(end))) / 86400000;
  };
  const covering = jobs.filter((j) => gap(j) === 0);
  if (covering.length) {
    const open = covering.filter(isOpen);
    return (open.length ? open : covering).sort((a, b) => day(b.requested_at).localeCompare(day(a.requested_at)))[0];
  }
  let best = null;
  let bestGap = Infinity;
  for (const j of jobs) {
    const g = gap(j);
    if (g < bestGap) { bestGap = g; best = j; }
  }
  return bestGap <= JOB_MATCH_SLACK_DAYS ? best : null;
}

async function autoVehicleJobPg(db, s, assetId, workDate, rawLabel, user = null) {
  const aid = Number(assetId);
  const open = await db.get(
    `SELECT id, workshop_id, type FROM ${s}.job_cards
      WHERE asset_id = ? AND ${jobstate.openSql()}
        AND CAST(COALESCE(requested_at, created_at) AS DATE) <= (?::date + (? * INTERVAL '1 day'))
        AND ?::date <= (CURRENT_DATE + (? * INTERVAL '1 day'))
      ORDER BY CAST(COALESCE(requested_at, created_at) AS DATE) DESC, id DESC LIMIT 1`,
    [aid, workDate, JOB_MATCH_SLACK_DAYS, workDate, JOB_MATCH_SLACK_DAYS]
  );
  if (open && (!user || (await scope.mayReachAsync(user, open.workshop_id)))) {
    return { id: Number(open.id), created: false };
  }
  const ws = user ? await workshops.homeOfAsync(user) : await workshops.defaultIdAsync();
  const wsKey = Number(ws || 0);
  const ym = workDate.slice(0, 7);
  const mine = await db.get(
    `SELECT id FROM ${s}.job_cards
      WHERE asset_id = ? AND legacy_ref = 'auto-container-labour'
        AND substr(CAST(COALESCE(completed_at, requested_at) AS TEXT), 1, 7) = ?
        AND COALESCE(workshop_id, 0) = ?
      ORDER BY id DESC LIMIT 1`,
    [aid, ym, wsKey]
  );
  if (mine) {
    await db.run(
      `UPDATE ${s}.job_cards
          SET requested_at = LEAST(COALESCE(requested_at, ?::timestamptz), ?::timestamptz),
              completed_at = GREATEST(COALESCE(completed_at, ?::timestamptz), ?::timestamptz),
              closed_at    = GREATEST(COALESCE(closed_at, ?::timestamptz), ?::timestamptz),
              updated_at   = NOW()
        WHERE id = ?`,
      [workDate, workDate, workDate, workDate, workDate, workDate, Number(mine.id)]
    );
    return { id: Number(mine.id), created: false };
  }
  const autoSite = await resolveProjectForAssetPg(aid, workDate);
  const jobNo = await nextAutoJobNoPg(db, s, workDate);
  const label = await assetLabelPg(aid, rawLabel);
  const created = await db.get(
    `INSERT INTO ${s}.job_cards
       (job_no, asset_id, project_id, project_id_source, type, description, status, requested_by,
        requested_at, started_at, completed_at, closed_at, synthesized_no, legacy_ref, workshop_id, updated_at)
     VALUES (?, ?, ?, ?, 'repair', ?, 'CLOSED', 'system', ?::timestamptz, ?, ?::timestamptz, ?::timestamptz, 1, 'auto-container-labour', ?, NOW())
     RETURNING id`,
    [jobNo, aid, autoSite.project_id, autoSite.project_id_source, `Daily work for ${label} (auto container)`, workDate, workDate, workDate, workDate, ws || 1]
  );
  return { id: Number(created.id), created: true };
}

async function insertDailyWorkEntryPg(db, user, body = {}, { allowUnassignedGeneralFallback = false } = {}) {
  const s = db.schema;
  const workDate = String(body.work_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate)) {
    throw Object.assign(new Error('A valid work date (YYYY-MM-DD) is required'), { status: 400 });
  }
  const isExternal = Boolean(body.is_external);
  const hours = isExternal ? 0 : Number(body.hours || 0);
  const mechanic = String(body.mechanic || '').trim() || null;
  let description = String(body.description || '').trim() || null;
  if (!isExternal && !(hours > 0)) throw Object.assign(new Error('Enter the hours worked'), { status: 400 });
  if (!isExternal && !mechanic) throw Object.assign(new Error('Enter the mechanic(s) who did the work'), { status: 400 });

  const homeWs = user ? await workshops.homeOfAsync(user) : await workshops.defaultIdAsync();
  await assertDailyWorkDaysOpenPg(db, [workDate], homeWs);

  const rawVeh = String(body.asset || '').trim();
  const serviceId = body.service_id ? Number(body.service_id) : null;
  let workType = (serviceId || body.work_type === 'service') ? 'service' : (body.work_type === 'fabrication' ? 'fabrication' : 'repair');
  let jobId = null;
  let unresolved = null;
  let autoCreated = false;
  let explicitAssetId = body.asset_id ? Number(body.asset_id) : null;

  if (serviceId) {
    const svc = await db.get(`SELECT id, asset_id, service_date, job_no FROM ${s}.service_jobs WHERE id = ?`, [serviceId]);
    if (svc) {
      const svcAsset = explicitAssetId || (svc.asset_id ? Number(svc.asset_id) : null);
      if (svcAsset) {
        explicitAssetId = svcAsset;
        const jobRow = await jobForEntryPg(db, s, svcAsset, workDate);
        if (jobRow) jobId = Number(jobRow.id);
        else {
          const auto = await autoVehicleJobPg(db, s, svcAsset, workDate, rawVeh || null, user);
          jobId = auto.id;
          autoCreated = auto.created;
        }
      } else {
        jobId = await generalWorkshopJobPg(db, s, homeWs);
      }
    }
  }

  if (!jobId && body.request_type === 'general') {
    let aid = explicitAssetId;
    if (!aid && rawVeh) {
      const r = await resolveAsset(rawVeh, { source: 'daily_work' }, coreDb());
      aid = r.assetId ? Number(r.assetId) : null;
      if (!r.resolved) unresolved = { raw: rawVeh };
    }
    if (aid) {
      explicitAssetId = aid;
      const auto = await autoVehicleJobPg(db, s, aid, workDate, rawVeh || null, user);
      jobId = auto.id;
      autoCreated = auto.created;
    } else {
      jobId = await generalWorkshopJobPg(db, s, homeWs);
      if (rawVeh) description = description ? `${rawVeh} — ${description}` : rawVeh;
    }
  } else if (!jobId && body.job_id) {
    jobId = Number(body.job_id);
  } else if (!jobId) {
    let aid = explicitAssetId;
    if (!aid && rawVeh) {
      const r = await resolveAsset(rawVeh, { source: 'daily_work' }, coreDb());
      aid = r.assetId ? Number(r.assetId) : null;
      if (!r.resolved) unresolved = { raw: rawVeh };
    }
    if (aid) {
      explicitAssetId = aid;
      const jobRow = await jobForEntryPg(db, s, aid, workDate);
      if (jobRow) jobId = Number(jobRow.id);
      else {
        const auto = await autoVehicleJobPg(db, s, aid, workDate, rawVeh || null, user);
        jobId = auto.id;
        autoCreated = auto.created;
      }
    } else if (allowUnassignedGeneralFallback) {
      jobId = await generalWorkshopJobPg(db, s, homeWs);
    } else {
      throw Object.assign(new Error('Choose General, or pick the machine/vehicle job card.'), { status: 422 });
    }
  }

  const job = await assertDailyWorkAllowedPg(db, jobId, user, [workDate], { allowAutoContainer: !body.job_id });
  if (!job) throw Object.assign(new Error('Job not found'), { status: 404 });
  if (job.type === 'fabrication') workType = 'fabrication';

  const lineAsset = explicitAssetId || (job.asset_id ? Number(job.asset_id) : null);
  const extVal = body.external_value != null && body.external_value !== '' ? Number(body.external_value) : 0;
  const outsideLab = body.outside_labour != null && body.outside_labour !== '' ? Math.max(0, Number(body.outside_labour)) : null;

  const row = await db.get(
    `INSERT INTO ${s}.job_daily_work
       (job_id, work_date, mechanic, description, hours, is_external, external_value, outside_labour, asset_id, travel, service_id, work_type)
     VALUES (?, ?::date, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *, CAST(work_date AS TEXT) AS work_date_str`,
    [
      jobId, workDate, mechanic, description, hours, isExternal,
      isExternal ? extVal : 0, outsideLab, lineAsset,
      body.travel && !isExternal ? 1 : 0, serviceId, workType,
    ]
  );

  return {
    id: Number(row.id),
    job_id: Number(job.id),
    job_no: job.job_no,
    date: row.work_date_str || workDate,
    work_date: row.work_date_str || workDate,
    unresolved,
    auto_created: autoCreated,
    outside_labour: outsideLab,
  };
}

async function createDailyWork(user, body = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const created = await db.withTransaction(async (tx) => insertDailyWorkEntryPg(tx, user, body, { allowUnassignedGeneralFallback: false }));
  if (!body._skipSync) {
    await syncJobLabourForMonthPg(db, created.date.slice(0, 7));
    if (created.job_id) await refreshJobCardsTotalsPg(db, [created.job_id], s);
  }
  await audit.recordAsync({
    userId: user ? user.id : null,
    entity: 'job_daily_work',
    entityId: created.id,
    action: 'create',
    after: { job_no: created.job_no, date: created.date, auto_created: created.auto_created, outside_labour: created.outside_labour },
  });
  return {
    id: created.id,
    job_id: created.job_id,
    job_no: created.job_no,
    date: created.date,
    work_date: created.work_date,
    unresolved: created.unresolved,
    auto_created: created.auto_created,
  };
}

async function updateDailyWork(user, id, body = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const wid = Number(id);
  const existing = await db.get(`SELECT *, CAST(work_date AS TEXT) AS work_date_str FROM ${s}.job_daily_work WHERE id = ?`, [wid]);
  if (!existing) return null;

  let targetJobId = null;
  if (body.job_id !== undefined) {
    if (!isAdmin(user)) {
      throw Object.assign(new Error('Only System Admin can change the assigned job card of a daily work entry'), { status: 403 });
    }
    targetJobId = Number(body.job_id) || null;
    if (!targetJobId) throw Object.assign(new Error('Select a valid job card'), { status: 400 });
    const targetCard = await db.get(`SELECT id FROM ${s}.job_cards WHERE id = ?`, [targetJobId]);
    if (!targetCard) throw Object.assign(new Error('Target job card not found'), { status: 404 });
  }

  const sets = [];
  const params = [];
  if (body.work_date !== undefined) {
    const d = String(body.work_date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw Object.assign(new Error('A valid work date (YYYY-MM-DD) is required'), { status: 400 });
    if (d !== existing.work_date_str) { sets.push('work_date = ?::date'); params.push(d); }
  }
  if (body.mechanic !== undefined) { sets.push('mechanic = ?'); params.push(String(body.mechanic || '').trim() || null); }
  if (body.description !== undefined) { sets.push('description = ?'); params.push(String(body.description || '').trim() || null); }
  if (body.hours !== undefined) { sets.push('hours = ?'); params.push(Number(body.hours || 0)); }
  if (body.is_external !== undefined) { sets.push('is_external = ?'); params.push(Boolean(body.is_external)); }
  if (body.external_value !== undefined) { sets.push('external_value = ?'); params.push(body.external_value === '' || body.external_value == null ? null : Number(body.external_value)); }
  if (body.outside_labour !== undefined) { sets.push('outside_labour = ?'); params.push(body.outside_labour === '' || body.outside_labour == null ? null : Math.max(0, Number(body.outside_labour))); }
  if (body.asset_id !== undefined) {
    if (body.asset_id === null || body.asset_id === '') {
      sets.push('asset_id = ?'); params.push(null);
    } else {
      const aid = Number(body.asset_id) || null;
      const assetRow = aid ? await coreDb().get('SELECT id FROM core.assets WHERE id = ?', [aid]) : null;
      if (!assetRow) throw Object.assign(new Error('Unknown vehicle'), { status: 400 });
      sets.push('asset_id = ?'); params.push(aid);
    }
  }
  if (body.service_id !== undefined) { sets.push('service_id = ?'); params.push(body.service_id ? Number(body.service_id) : null); }
  if (body.work_type !== undefined) { sets.push('work_type = ?'); params.push(body.work_type || 'repair'); }
  if (body.travel !== undefined) { sets.push('travel = ?'); params.push(body.travel ? 1 : 0); }

  const jobChanged = targetJobId && targetJobId !== Number(existing.job_id);
  if (!sets.length && !jobChanged) {
    throw Object.assign(new Error('Nothing to update'), { status: 400 });
  }

  if (sets.length) {
    const nextDate = body.work_date !== undefined ? String(body.work_date).slice(0, 10) : null;
    await assertDailyWorkAllowedPg(db, jobChanged ? targetJobId : existing.job_id, user, [existing.work_date_str, nextDate]);
  }
  if (jobChanged) {
    sets.push('job_id = ?');
    params.push(targetJobId);
  }
  if (sets.length) {
    await db.run(`UPDATE ${s}.job_daily_work SET ${sets.join(', ')} WHERE id = ?`, [...params, wid]);
  }
  const updated = await db.get(`SELECT *, CAST(work_date AS TEXT) AS work_date FROM ${s}.job_daily_work WHERE id = ?`, [wid]);
  if (!body._skipSync && sets.length) {
    const months = new Set([existing.work_date_str, updated && updated.work_date].filter(Boolean).map((d) => String(d).slice(0, 7)));
    for (const m of months) await syncJobLabourForMonthPg(db, m);
    const affectedJobs = [existing.job_id, updated && updated.job_id].filter(Boolean);
    if (affectedJobs.length) await refreshJobCardsTotalsPg(db, affectedJobs, s);
  }
  await audit.recordAsync({
    userId: user ? user.id : null,
    entity: 'job_daily_work',
    entityId: wid,
    action: 'edit',
    before: { job_id: existing.job_id, hours: existing.hours, mechanic: existing.mechanic, description: existing.description, work_date: existing.work_date_str, outside_labour: existing.outside_labour },
    after: body,
  });
  const rateCtx = await loadLabourRateContextPg(db, s);
  return { ...updated, ...computeEntryLabour(rateCtx, updated) };
}

async function deleteDailyWork(user, id) {
  const db = await workshopDb(user);
  const s = db.schema;
  const wid = Number(id);
  const existing = await db.get(`SELECT *, CAST(work_date AS TEXT) AS work_date_str FROM ${s}.job_daily_work WHERE id = ?`, [wid]);
  if (!existing) return null;
  await assertDailyWorkAllowedPg(db, existing.job_id, user, [existing.work_date_str]);
  await db.run(`DELETE FROM ${s}.job_daily_work WHERE id = ?`, [wid]);
  if (existing.work_date_str) await syncJobLabourForMonthPg(db, existing.work_date_str.slice(0, 7));
  if (existing.job_id) await refreshJobCardsTotalsPg(db, [existing.job_id], s);
  await audit.recordAsync({
    userId: user ? user.id : null,
    entity: 'job_daily_work',
    entityId: wid,
    action: 'delete',
    before: { job_id: existing.job_id, work_date: existing.work_date_str, mechanic: existing.mechanic, description: existing.description, hours: existing.hours, outside_labour: existing.outside_labour },
  });
  return { ok: true, deleted: wid };
}

async function updateDailyWorkOutsideCost(user, id, outsideLabour) {
  const db = await workshopDb(user);
  const s = db.schema;
  const wid = Number(id);
  const existing = await db.get(`SELECT *, CAST(work_date AS TEXT) AS work_date_str FROM ${s}.job_daily_work WHERE id = ?`, [wid]);
  if (!existing) return null;
  await assertDailyWorkAllowedPg(db, existing.job_id, user, [existing.work_date_str]);
  const val = (outsideLabour === null || outsideLabour === '' || outsideLabour === undefined) ? null : Number(outsideLabour);
  if (val !== null && val < 0) throw Object.assign(new Error('Outside cost cannot be negative'), { status: 400 });
  await db.run(`UPDATE ${s}.job_daily_work SET outside_labour = ? WHERE id = ?`, [val, wid]);
  if (existing.job_id) await refreshJobCardsTotalsPg(db, [existing.job_id], s);
  await audit.recordAsync({
    userId: user ? user.id : null,
    entity: 'job_daily_work',
    entityId: wid,
    action: 'edit',
    before: { outside_labour: existing.outside_labour },
    after: { outside_labour: val },
  });
  return { ok: true, id: wid, outside_labour: val };
}

async function bulkLogDailyWork(user, body = {}) {
  const date = String(body.date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw Object.assign(new Error('Valid date (YYYY-MM-DD) required'), { status: 400 });
  const entries = Array.isArray(body.entries) ? body.entries : [];
  if (!entries.length) throw Object.assign(new Error('entries array required'), { status: 400 });
  const db = await workshopDb(user);
  const homeWs = user ? await workshops.homeOfAsync(user) : await workshops.defaultIdAsync();
  await assertDailyWorkDaysOpenPg(db, [date], homeWs);

  const created = [];
  const months = new Set();
  const jobIds = new Set();
  await db.withTransaction(async (tx) => {
    for (const e of entries) {
      const mechanic = String((e && e.mechanic) || '').trim();
      const hours = Number((e && e.hours) || 0);
      const isExt = Boolean(e && e.is_external);
      if (!mechanic) continue;
      if (!(hours > 0) && !isExt) continue;
      const wd = String((e && e.work_date) || date).slice(0, 10);
      const row = await insertDailyWorkEntryPg(tx, user, { ...e, work_date: wd }, { allowUnassignedGeneralFallback: true });
      created.push(row.id);
      if (row.date) months.add(String(row.date).slice(0, 7));
      if (row.job_id) jobIds.add(Number(row.job_id));
    }
  });
  for (const m of months) await syncJobLabourForMonthPg(db, m);
  if (jobIds.size) await refreshJobCardsTotalsPg(db, [...jobIds], db.schema);
  await audit.recordAsync({
    userId: user ? user.id : null,
    entity: 'job_daily_work',
    action: 'bulk_log',
    after: { date, count: created.length, jobs: [...jobIds] },
  });
  return { ok: true, date, entries_logged: created.length, created_count: created.length, created_ids: created, jobs_affected: jobIds.size };
}

async function batchUpdateDailyWork(user, updates = []) {
  if (!Array.isArray(updates) || !updates.length) {
    throw Object.assign(new Error('Provide an array of updates'), { status: 400 });
  }
  const db = await workshopDb(user);
  let count = 0;
  const months = new Set();
  const jobIds = new Set();
  for (const item of updates) {
    const id = Number(item.id);
    if (!id) continue;
    const patch = { _skipSync: true };
    if (item.hours !== undefined && item.hours !== null && item.hours !== '') patch.hours = Number(item.hours);
    if (item.outside_labour !== undefined) patch.outside_labour = item.outside_labour;
    if (Object.keys(patch).length > 1) {
      const updated = await updateDailyWork(user, id, patch);
      if (updated) {
        count++;
        if (updated.work_date) months.add(String(updated.work_date).slice(0, 7));
        if (updated.job_id) jobIds.add(Number(updated.job_id));
      }
    }
  }
  for (const m of months) await syncJobLabourForMonthPg(db, m);
  if (jobIds.size) await refreshJobCardsTotalsPg(db, [...jobIds], db.schema);
  return { ok: true, success: true, updated_count: count, affected_jobs: jobIds.size };
}

module.exports = {
  isPg,
  todayIso,
  attendanceSettings,
  saveAttendanceSettings,
  attendanceDay,
  saveAttendanceDay,
  saveAttendanceTimesDay,
  signoffAttendanceDay,
  unlockAttendanceDay,
  bookRestAttendanceDay,
  attendanceMonth,
  attendanceMonthGrid,
  fieldSettings,
  saveFieldSettings,
  fieldPlaces,
  fieldBoard,
  fieldMonth,
  fieldJob,
  reportFieldBreakdown,
  updateFieldJob,
  stampFieldJob,
  listDailyWork,
  createDailyWork,
  updateDailyWork,
  deleteDailyWork,
  updateDailyWorkOutsideCost,
  bulkLogDailyWork,
  batchUpdateDailyWork,
  mechanicsKpi,
  listWorkshops,
  createWorkshop,
  updateWorkshop,
  setWorkshopStore,
  setWorkshopsSeparate,
  moveWorkshopMechanic,
};
