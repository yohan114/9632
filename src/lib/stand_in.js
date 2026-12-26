'use strict';

// ===========================================================================
// WorkshopOne — Stand-in approval delegation constants and pure helpers.
// Persistence & resolution run through PostgreSQL 16+ repos (authRepo, batchAPostgres, access route).
// ===========================================================================

const MAX_DELEGATION_DAYS = 30;

const DELEGATABLE_CAPS = new Set([
  'jobrequests.certify',
  'jobrequests.approve',
  'jobrequests.reject',
  'stores.mrn.certify',
  'stores.mrn.approve',
  'stores.mrn.reject',
  'jobs.approve_transport',
  'jobs.approve_operations',
  'jobs.close',
  'jobs.close_on_date',
  'jobs.reject',
  'jobs.return',
  'counts.approve',
  'disposals.approve',
  'tools.scrap.approve',
]);

function isDelegatable(cap) {
  return DELEGATABLE_CAPS.has(cap);
}

function todayDate() {
  return new Date().toISOString().slice(0, 10);
}

function validateDates(start, end) {
  const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRegex.test(start)) throw new Error('Start date must be in YYYY-MM-DD format');
  if (!dateRegex.test(end)) throw new Error('End date must be in YYYY-MM-DD format');
  if (start > end) throw new Error('Start date cannot be after end date');

  const s = new Date(`${start}T00:00:00Z`);
  const e = new Date(`${end}T00:00:00Z`);
  const diffDays = Math.round((e - s) / (1000 * 60 * 60 * 24)) + 1;
  if (diffDays > MAX_DELEGATION_DAYS) {
    throw new Error(`A hand-over cannot exceed ${MAX_DELEGATION_DAYS} days (requested: ${diffDays} days)`);
  }
}

/** Formats signature label: "Ruwan for Nimal" if acting for Nimal, else "Ruwan". */
function formatSignerName(actorUser, actingForUser) {
  const actorName = (actorUser && (actorUser.full_name || actorUser.username)) || 'user';
  if (!actingForUser) return actorName;
  const granterName = actingForUser.full_name || actingForUser.username || 'manager';
  return `${actorName} for ${granterName}`;
}

module.exports = {
  MAX_DELEGATION_DAYS,
  DELEGATABLE_CAPS,
  isDelegatable,
  todayDate,
  validateDates,
  formatSignerName,
};
