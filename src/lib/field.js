'use strict';

// ===========================================================================
// Field work — pure view/time calculation helpers (PostgreSQL 16+).
// Database operations run through src/db/repos/operationsRepo.js.
// ===========================================================================

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const KM_RATE = 'field_km_rate';

function nowStamp() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace('T', ' ');
}

const ms = (s) => Date.parse(String(s).replace(' ', 'T'));

function hoursBetween(a, b) {
  if (!a) return null;
  const end = b ? ms(b) : ms(nowStamp());
  return r2((end - ms(a)) / 3600000);
}

function viewWithTravel(job, travel) {
  const transport = job.field && job.field_km > 0 && job.field_km_rate != null ? r2(job.field_km * job.field_km_rate) : 0;
  const final = ['CLOSED', 'REJECTED'].includes(job.status);
  return {
    field: !!job.field,
    breakdown: !!job.breakdown,
    place: job.field_place || null,
    location: job.field_location || null,
    reported_at: job.reported_at || null,
    arrived_at: job.arrived_at || null,
    working_at: job.working_at || null,
    km: job.field_km == null ? null : job.field_km,
    km_rate: job.field_km_rate == null ? null : job.field_km_rate,
    transport_cost: transport,
    travel_hours: travel,
    response_hours: job.reported_at && job.arrived_at ? hoursBetween(job.reported_at, job.arrived_at) : null,
    downtime_hours: job.reported_at && job.working_at ? hoursBetween(job.reported_at, job.working_at) : null,
    down: !!job.field && !job.working_at && !final,
    down_hours: !!job.field && !job.working_at && !final && job.reported_at ? hoursBetween(job.reported_at) : null,
  };
}

function viewFromDailyWork(job, dailyWork) {
  const travel = r2((dailyWork || []).reduce((sum, row) => sum + (row.travel ? Number(row.hours) || 0 : 0), 0));
  return viewWithTravel(job, travel);
}

module.exports = {
  KM_RATE,
  nowStamp,
  hoursBetween,
  viewFromDailyWork,
};
