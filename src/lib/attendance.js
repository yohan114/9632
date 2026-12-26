'use strict';

// ===========================================================================
// Mechanic attendance — pure date/time/tally helpers (PostgreSQL 16+).
// Database queries run through src/db/repos/operationsRepo.js.
// ===========================================================================

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const pad = (n) => String(n).padStart(2, '0');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function today(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const isDate = (s) => DATE_RE.test(String(s || '')) && !Number.isNaN(new Date(`${s}T12:00:00Z`).getTime())
  && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;

function toMinutes(t) {
  const m = TIME_RE.exec(String(t == null ? '' : t).trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function normTime(t) {
  if (t == null || String(t).trim() === '') return null;
  const m = toMinutes(t);
  if (m == null) return undefined;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

const STATUSES = ['present', 'absent', 'leave', 'half_day', 'holiday'];
const OFF_STATUSES = ['absent', 'leave', 'holiday'];

function workedMinutes(a) {
  if (!a) return null;
  if (OFF_STATUSES.includes(a.status)) return 0;
  const i = toMinutes(a.time_in);
  const o = toMinutes(a.time_out);
  if (i == null || o == null) return null;
  let span = o - i;
  if (span < 0) span += 24 * 60;
  return Math.max(0, span - (Number(a.break_minutes) || 0));
}

const TALLY = {
  matched: { label: 'Matched', tone: 'green', red: false },
  unbooked: { label: 'Unbooked', tone: 'amber', red: false },
  over_booked: { label: 'Over-booked', tone: 'red', red: true },
  no_attendance: { label: 'No attendance', tone: 'red', red: true },
  absent_with_work: { label: 'Absent with work', tone: 'red', red: true },
  not_entered: { label: 'Not entered', tone: 'grey', red: false },
  incomplete: { label: 'Out time missing', tone: 'grey', red: false },
  off: { label: 'Off', tone: 'grey', red: false },
  before_start: { label: 'Before start', tone: 'grey', red: false },
};
const STATUS_LABEL = { present: 'Present', absent: 'Absent', leave: 'Leave', half_day: 'Half day', holiday: 'Holiday' };

function tallyOne(att, bookedHours, { tolerance, beforeStart }) {
  const worked = workedMinutes(att);
  const bookedMin = round2((Number(bookedHours) || 0) * 60);
  let key;
  if (beforeStart) key = 'before_start';
  else if (!att) key = bookedMin > 0 ? 'no_attendance' : 'not_entered';
  else if (OFF_STATUSES.includes(att.status)) key = bookedMin > 0 ? 'absent_with_work' : 'off';
  else if (worked == null) key = bookedMin > 0 ? 'no_attendance' : 'incomplete';
  else {
    const d = worked - bookedMin;
    if (Math.abs(d) <= tolerance + 1e-6) key = 'matched';
    else key = d > 0 ? 'unbooked' : 'over_booked';
  }
  const t = TALLY[key];
  let label = t.label;
  if (key === 'off') label = STATUS_LABEL[att.status];
  if (key === 'no_attendance' && att) label = 'In/out missing';
  return {
    worked_hours: worked == null ? null : round2(worked / 60),
    booked_hours: round2(bookedHours),
    diff_hours: worked == null ? null : round2((worked - bookedMin) / 60),
    tally: key,
    tally_label: label,
    tone: t.tone,
    red: t.red,
  };
}

module.exports = {
  today,
  addDays,
  isDate,
  toMinutes,
  normTime,
  STATUSES,
  OFF_STATUSES,
  workedMinutes,
  tallyOne,
};
