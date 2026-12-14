'use strict';

const { clientName } = require('../adapter');
const { coreDb, workshopDb } = require('../runtime');

const isPg = () => clientName === 'postgres';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayIso = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());

async function getSetting(key, fallback) {
  const row = await coreDb().get('SELECT value FROM core.settings WHERE key = ?', [key]);
  return row && row.value !== undefined && row.value !== null ? row.value : fallback;
}

async function attendanceSettings() {
  return {
    enabled: String(await getSetting('attendance.enabled', '0')) === '1',
    start_date: String(await getSetting('attendance.start_date', '2026-01-01')),
    shift_start: String(await getSetting('attendance.shift_start', '08:00')),
    shift_end: String(await getSetting('attendance.shift_end', '17:00')),
    break_minutes: Number(await getSetting('attendance.break_minutes', '60')) || 60,
    tolerance_minutes: Number(await getSetting('attendance.tolerance_minutes', '30')) || 30,
  };
}

async function attendanceDay(user, date) {
  const db = await workshopDb(user);
  const s = db.schema;
  const cfg = await attendanceSettings();
  const mechs = await db.all(
    `SELECT id, name, COALESCE(active, TRUE) AS active FROM ${s}.mechanics WHERE COALESCE(active, TRUE) = TRUE ORDER BY name`
  );
  const attRows = await db.all(
    `SELECT * FROM ${s}.mechanic_attendance WHERE work_date = ?`,
    [date]
  );
  const attByMech = new Map(attRows.map((r) => [Number(r.mechanic_id), r]));
  const workRows = await db.all(
    `SELECT mechanic, COALESCE(SUM(hours), 0)::double precision AS hours FROM ${s}.job_daily_work WHERE work_date = ? GROUP BY mechanic`,
    [date]
  );
  const bookedByName = new Map(workRows.map((r) => [String(r.mechanic || '').trim().toLowerCase(), Number(r.hours) || 0]));
  const signoff = await db.get(
    `SELECT * FROM ${s}.workday_signoffs WHERE work_date = ? AND unlocked_at IS NULL ORDER BY id DESC LIMIT 1`,
    [date]
  );

  const counts = { present: 0, absent: 0, leave: 0, unmarked: 0, matched: 0, unbooked: 0, overbooked: 0 };
  const rows = mechs.map((m) => {
    const a = attByMech.get(Number(m.id));
    const status = a ? a.status : 'unmarked';
    const attended_hours = a ? r2(a.attended_hours || a.hours || 0) : 0;
    const booked_hours = r2(bookedByName.get(String(m.name || '').trim().toLowerCase()) || 0);
    const diff_hours = r2(attended_hours - booked_hours);
    let tally = 'unmarked';
    if (status === 'present') {
      counts.present += 1;
      if (Math.abs(diff_hours) <= (cfg.tolerance_minutes / 60)) { tally = 'matched'; counts.matched += 1; }
      else if (diff_hours > 0) { tally = 'unbooked'; counts.unbooked += 1; }
      else { tally = 'overbooked'; counts.overbooked += 1; }
    } else if (status === 'absent') {
      counts.absent += 1;
      tally = 'absent';
    } else if (status === 'leave') {
      counts.leave += 1;
      tally = 'leave';
    } else {
      counts.unmarked += 1;
    }
    return {
      mechanic_id: Number(m.id),
      name: m.name,
      status,
      attended_hours,
      booked_hours,
      diff_hours,
      tally,
      note: a ? a.note : null,
    };
  });

  return {
    date,
    enabled: cfg.enabled,
    before_start: date < cfg.start_date,
    locked: Boolean(signoff),
    signoff: signoff || null,
    counts,
    red_count: counts.unbooked + counts.overbooked,
    rows,
    unmatched: [],
    unsigned_days: [],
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
  const jobs = await db.all(`
    SELECT j.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           p.name AS project_name, w.name AS workshop_name, w.code AS workshop_code
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
     WHERE j.field = TRUE AND j.status NOT IN ('CLOSED', 'REJECTED')
     ORDER BY CASE WHEN j.breakdown = TRUE AND j.working_at IS NULL THEN 0 ELSE 1 END,
              j.reported_at DESC NULLS LAST, j.id DESC
  `);
  const down = jobs.filter((j) => j.breakdown && !j.working_at);
  return {
    down_count: down.length,
    open_count: jobs.length,
    jobs,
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
  if (query.date) {
    conds.push('w.work_date = ?');
    params.push(String(query.date).slice(0, 10));
  }
  if (query.job_id) {
    conds.push('w.job_id = ?');
    params.push(Number(query.job_id));
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return db.all(`
    SELECT w.*, j.job_no, a.code AS asset_code
      FROM ${s}.job_daily_work w
      LEFT JOIN ${s}.job_cards j ON j.id = w.job_id
      LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, j.asset_id)
     ${where}
     ORDER BY w.work_date DESC, w.id DESC
     LIMIT 500
  `, params);
}

async function mechanicsKpi(req) {
  const db = await workshopDb(req.user);
  const s = db.schema;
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

  const conds = [];
  const params = [];
  if (isCustomRange) {
    conds.push('w.work_date >= ? AND w.work_date <= ?');
    params.push(qFrom, qTo);
  } else {
    conds.push(`TO_CHAR(w.work_date, 'YYYY-MM') = ?`);
    params.push(month);
  }
  if (req.query && req.query.workshop_id) {
    conds.push('j.workshop_id = ?');
    params.push(Number(req.query.workshop_id));
  }

  const rows = await db.all(`
    SELECT w.*, j.job_no, j.asset_id AS job_asset_id, j.workshop_id,
           j.outside_estimate::double precision AS job_outside_estimate,
           j.status AS job_status, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           ws.name AS workshop_name, ws.code AS workshop_code
      FROM ${s}.job_daily_work w
      JOIN ${s}.job_cards j ON j.id = w.job_id
      LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, j.asset_id)
      LEFT JOIN core.workshops ws ON ws.id = j.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY w.work_date DESC, w.id DESC
  `, params);

  const workshopsList = await coreDb().all(
    'SELECT id, code, name FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, name'
  );

  const byMech = new Map();
  let totalHours = 0;
  let totalOutside = 0;
  let pricedCount = 0;
  const distinctJobs = new Set();
  const distinctVehicles = new Set();

  for (const r of rows) {
    const name = String(r.mechanic || 'Unassigned').trim() || 'Unassigned';
    const hrs = Number(r.hours) || 0;
    const ext = Number(r.external_value) || 0;
    totalHours += hrs;
    totalOutside += ext;
    if (ext > 0) pricedCount += 1;
    if (r.job_id) distinctJobs.add(Number(r.job_id));
    if (r.asset_code) distinctVehicles.add(r.asset_code);
    if (!byMech.has(name)) {
      byMech.set(name, {
        name,
        entries_count: 0,
        total_hours: 0,
        internal_cost: 0,
        outside_cost: 0,
        net_savings: 0,
        roi_ratio: 0,
      });
    }
    const m = byMech.get(name);
    m.entries_count += 1;
    m.total_hours = r2(m.total_hours + hrs);
    m.outside_cost = r2(m.outside_cost + ext);
    m.net_savings = r2(m.outside_cost - m.internal_cost);
  }

  const mechanicsScorecard = Array.from(byMech.values()).sort((a, b) => b.total_hours - a.total_hours);
  const totalEntries = rows.length;
  const unpricedCount = totalEntries - pricedCount;
  const coveragePct = totalEntries > 0 ? r2((pricedCount / totalEntries) * 100) : 0;

  return {
    mode: isCustomRange ? 'range' : 'month',
    month: isCustomRange ? null : month,
    from: isCustomRange ? qFrom : `${month}-01`,
    to: isCustomRange ? qTo : `${month}-31`,
    period_label: isCustomRange ? `${qFrom} to ${qTo}` : month,
    available_months: months.map((m) => ({ month: m, label: m })),
    workshops: workshopsList,
    period: {
      mode: isCustomRange ? 'range' : 'month',
      month: isCustomRange ? null : month,
      month_label: isCustomRange ? `${qFrom} to ${qTo}` : month,
      from: isCustomRange ? qFrom : `${month}-01`,
      to: isCustomRange ? qTo : `${month}-31`,
      available_months: months.map((m) => ({ month: m, label: m })),
      workshops: workshopsList,
      attendance: { enabled: false },
    },
    summary: {
      mechanics_count: mechanicsScorecard.length,
      entries_count: totalEntries,
      priced_entries_count: pricedCount,
      entries_with_outside_cost: pricedCount,
      unpriced_entries_count: unpricedCount,
      entries_missing_outside_cost: unpricedCount,
      coverage_pct: coveragePct,
      total_line_hours: r2(totalHours),
      total_mechanic_hours: r2(totalHours),
      total_hours: r2(totalHours),
      regular_hours: r2(totalHours),
      travel_hours: 0,
      service_hours: 0,
      repair_hours: r2(totalHours),
      fabrication_hours: 0,
      distinct_services_count: 0,
      total_internal_cost: 0,
      internal_cost: 0,
      total_outside_cost: r2(totalOutside),
      outside_cost: r2(totalOutside),
      job_outside_estimate_total: 0,
      external_outsource_total: 0,
      net_savings: r2(totalOutside),
      roi_ratio: 0,
      avg_value_per_hr: totalHours > 0 ? r2(totalOutside / totalHours) : 0,
      effective_value_per_hr: totalHours > 0 ? r2(totalOutside / totalHours) : 0,
      avg_wage_per_hr: 0,
      avg_hourly_cost: 0,
      distinct_jobs_count: distinctJobs.size,
      distinct_vehicles_count: distinctVehicles.size,
    },
    mechanics: mechanicsScorecard,
    unpriced_lines: [],
    daily_trend: [],
    top_vehicles: [],
  };
}

async function listWorkshops(user) {
  const workshops = await coreDb().all(
    'SELECT * FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, name'
  );
  const stores = await coreDb().all(
    'SELECT * FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'
  );
  const defaultWs = workshops.find((w) => w.is_default) || workshops[0] || null;
  const mine = (user && (user.activeWorkshopId || user.workshop_id)) || (defaultWs ? Number(defaultWs.id) : null);
  return {
    workshops,
    multi: workshops.length > 1,
    default_id: defaultWs ? Number(defaultWs.id) : null,
    mine,
    separate: false,
    separate_in_force: false,
    sees_all: true,
    stores,
    stores_multi: stores.length > 1,
    store_of: Object.fromEntries(workshops.map((w) => [w.id, stores.find((st) => Number(st.workshop_id) === Number(w.id))?.id || null])),
  };
}

module.exports = {
  isPg,
  todayIso,
  attendanceSettings,
  attendanceDay,
  attendanceMonth,
  fieldSettings,
  fieldPlaces,
  fieldBoard,
  fieldMonth,
  fieldJob,
  listDailyWork,
  mechanicsKpi,
  listWorkshops,
};
