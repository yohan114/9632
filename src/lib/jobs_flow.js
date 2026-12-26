'use strict';

// ===========================================================================
// Job Cards Flow — pure workflow metadata, road calculation, and visibility helpers.
// All database queries execute through src/db/repos/jobFlowPostgres.js (PostgreSQL 16+).
// ===========================================================================

const { reaches } = require('./permissions');

/** May this person see a module's records at all (admin: always)? */
const sees = (user, module) => reaches(user, module);

const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const day10 = (v) => (v ? String(v).slice(0, 10) : null);

const ROAD = [
  ['requested', 'Requested'],
  ['approved', 'Approved'],
  ['workshop', 'In workshop'],
  ['working', 'Working'],
  ['done', 'Work done'],
  ['priced', 'Prices in'],
  ['closed', 'Closed'],
];

const AT = {
  REQUESTED: 1,
  APPROVED_TRANSPORT: 1,
  APPROVED_OPERATIONS: 2,
  IN_WORKSHOP: 3,
  IN_PROGRESS: 3,
  WORK_COMPLETE: 5,
  PARTIALLY_CLOSED: 5,
  CLOSED: ROAD.length,
};

function roadOf(status, { rejected = false, priced = false, approved = false } = {}) {
  let now = rejected || status === 'REJECTED' ? -1 : (status ? AT[status] : (approved ? 2 : 1));
  if (priced && now === AT.WORK_COMPLETE) now++;
  return ROAD.map(([key, label], i) => {
    let state;
    if (now === -1) state = i === 0 ? 'done' : (i === 1 ? 'stop' : 'todo');
    else state = i < now ? 'done' : (i === now ? 'now' : 'todo');
    return { key, label, state };
  });
}

const STEPS = ['open', 'to_certify', 'to_approve', 'to_open', 'transport', 'operations', 'reopen', 'stuck', 'approved', 'rejected'];
const OPEN_STEPS = ['to_certify', 'to_approve', 'to_open', 'transport', 'operations', 'reopen'];
const ONGOING = ['APPROVED_OPERATIONS', 'IN_WORKSHOP', 'IN_PROGRESS'];
const RED_AFTER = 3;
const REASONS = {
  waiting_mechanic: 'Waiting for a mechanic',
  waiting_parts: 'Waiting for parts (not in Stores)',
  outside_repair: 'Outside repair',
  waiting_decision: 'Waiting for a decision',
  vehicle_away: 'Vehicle not here',
  other: 'Other',
};
const SHOW = ['all', 'today', 'idle', 'red', 'not_started', 'parts', 'no_reason', 'field'];

function workingDays(from, to) {
  const a = Date.parse(day10(from));
  const b = Date.parse(day10(to));
  if (!(b > a)) return 0;
  const days = Math.round((b - a) / 86400000);
  const dow = new Date(a).getUTCDay();
  let n = Math.floor(days / 7) * 6;
  for (let i = 1; i <= days % 7; i++) if ((dow + i) % 7 !== 0) n++;
  return n;
}

function attendedState(r, now = today()) {
  if (!r.last_work) {
    const idle = workingDays(r.approved_ops_at || r.started_at || r.requested_at, now);
    return { state: 'not_started', idle };
  }
  if (day10(r.last_work) >= now) return { state: 'today', idle: 0 };
  const idle = Math.max(1, workingDays(r.last_work, now));
  return { state: idle >= RED_AFTER ? 'red' : 'amber', idle };
}

module.exports = {
  ROAD,
  STEPS,
  OPEN_STEPS,
  REASONS,
  SHOW,
  ONGOING,
  roadOf,
  sees,
  workingDays,
  attendedState,
};
