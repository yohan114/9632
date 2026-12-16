'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('operationsRepo.attendanceDay returns full attendanceCard contract (lines, attendance, worked_hours, active, tone, tally_label, unmatched)', async (t) => {
  const root = path.resolve(__dirname, '..');
  const opsPath = require.resolve(path.join(root, 'src/db/repos/operationsRepo.js'));
  const runtimePath = require.resolve(path.join(root, 'src/db/runtime.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));

  const saved = new Map();
  for (const p of [opsPath, runtimePath, adapterPath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }
  t.after(() => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  const coreDbStub = {
    async all(sql) {
      if (/attendance\.%/i.test(sql)) {
        return [
          { key: 'attendance.enabled', value: '1' },
          { key: 'attendance.start_date', value: '2026-01-01' },
          { key: 'attendance.shift_start', value: '08:00' },
          { key: 'attendance.shift_end', value: '17:00' },
          { key: 'attendance.break_minutes', value: '60' },
          { key: 'attendance.tolerance_minutes', value: '30' },
        ];
      }
      return [];
    },
    async get() { return null; },
  };

  const workshopDbStub = {
    schema: 'cw',
    async all(sql) {
      if (/FROM cw\.mechanics/i.test(sql)) {
        return [
          { id: 1, name: 'Kamal', active: true, left_date: null },
          { id: 2, name: 'Sunil', active: true, left_date: null },
        ];
      }
      if (/FROM cw\.mechanic_attendance/i.test(sql)) {
        return [
          { id: 10, mechanic_id: 1, work_date: '2026-12-16', status: 'present', time_in: '08:00', time_out: '17:00', break_minutes: 60, note: 'On time', unbooked_reason: null, recorded_by: 1 },
        ];
      }
      if (/FROM cw\.job_daily_work/i.test(sql)) {
        return [
          { id: 501, job_id: 99, mechanic: 'Kamal, Mystery Tech', hours: 8, description: 'Hydraulic pump', job_no: 'JC-099', workshop_id: 1 },
        ];
      }
      if (/FROM cw\.mechanic_aliases/i.test(sql)) {
        return [];
      }
      return [];
    },
    async get(sql) {
      if (/FROM cw\.workday_signoffs/i.test(sql)) return null;
      return null;
    },
  };

  require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true, exports: { clientName: 'postgres' } };
  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: { coreDb: () => coreDbStub, workshopDb: async () => workshopDbStub },
  };

  const ops = require(opsPath);
  const res = await ops.attendanceDay({ id: 1, username: 'admin', roles: ['admin'] }, '2026-12-16');

  assert.equal(res.enabled, true);
  assert.equal(res.rows.length, 2);

  const kamal = res.rows.find((r) => r.name === 'Kamal');
  assert.ok(kamal);
  assert.equal(kamal.active, true);
  assert.equal(kamal.worked_hours, 8);
  assert.equal(kamal.booked_hours, 8);
  assert.equal(kamal.tally, 'matched');
  assert.equal(kamal.tally_label, 'Matched');
  assert.equal(kamal.tone, 'green');
  assert.equal(kamal.red, false);
  assert.ok(Array.isArray(kamal.lines));
  assert.equal(kamal.lines.length, 1);
  assert.equal(kamal.lines[0].job_no, 'JC-099');
  assert.equal(kamal.attendance.status, 'present');
  assert.equal(kamal.attendance.time_in, '08:00');

  const sunil = res.rows.find((r) => r.name === 'Sunil');
  assert.ok(sunil);
  assert.equal(sunil.attendance, null);
  assert.ok(Array.isArray(sunil.lines));
  assert.equal(sunil.lines.length, 0);
  assert.equal(sunil.tally, 'not_entered');
  assert.equal(res.counts.not_entered, 1);
  assert.equal(res.counts.matched, 1);

  assert.equal(res.unmatched.length, 1);
  assert.equal(res.unmatched[0].name, 'Mystery Tech');
  assert.equal(res.unmatched[0].hours, 8);
  assert.equal(res.totals.unmatched_hours, 8);
});

test('attendanceDay filters by workerType=labour (excluding staff) and saveAttendanceDay supports clear:true', async (t) => {
  const root = path.resolve(__dirname, '..');
  const opsPath = require.resolve(path.join(root, 'src/db/repos/operationsRepo.js'));
  const runtimePath = require.resolve(path.join(root, 'src/db/runtime.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));

  const saved = new Map();
  for (const p of [opsPath, runtimePath, adapterPath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }
  t.after(() => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  const deleted = [];
  const coreDbStub = {
    async all() {
      return [
        { key: 'attendance.enabled', value: '1' },
        { key: 'attendance.start_date', value: '2026-01-01' },
        { key: 'attendance.shift_start', value: '08:00' },
        { key: 'attendance.shift_end', value: '17:00' },
        { key: 'attendance.break_minutes', value: '60' },
        { key: 'attendance.tolerance_minutes', value: '30' },
      ];
    },
    async get() { return null; },
  };
  const workshopDbStub = {
    schema: 'cw',
    async all(sql) {
      if (/FROM cw\.mechanics/i.test(sql)) {
        return [
          { id: 1, name: 'Anura', active: true, left_date: null, worker_type: 'labour', salary_basis: 'hourly', hourly_rate: 425 },
          { id: 2, name: 'Malinga', active: true, left_date: null, worker_type: 'staff', designation: 'Manager', salary_basis: 'monthly', monthly_salary: 105000 },
        ];
      }
      return [];
    },
    async get() { return null; },
    async run(sql, params) {
      if (/DELETE FROM cw\.mechanic_attendance/i.test(sql)) deleted.push(params);
      return { changes: 1 };
    },
  };

  require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true, exports: { clientName: 'postgres' } };
  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: { coreDb: () => coreDbStub, workshopDb: async () => workshopDbStub },
  };

  const ops = require(opsPath);
  const allRes = await ops.attendanceDay({ id: 1, username: 'admin', roles: ['admin'] }, '2026-12-16');
  assert.equal(allRes.rows.length, 2);
  assert.equal(allRes.rows.find((r) => r.name === 'Malinga').worker_type, 'staff');

  const labourOnly = await ops.attendanceDay({ id: 1, username: 'admin', roles: ['admin'] }, '2026-12-16', { workerType: 'labour' });
  assert.equal(labourOnly.rows.length, 1);
  assert.equal(labourOnly.rows[0].name, 'Anura');

  await ops.saveAttendanceDay({ id: 1, username: 'admin', roles: ['admin'] }, '2026-12-16', [{ mechanic_id: 1, clear: true }]);
  assert.equal(deleted.length, 1);
  assert.deepEqual(deleted[0], [1, '2026-12-16']);
});

test('attendanceDay calculates month_working_days, month_ot_hours, and month_total_wages from daily_rate + ot_rate', async (t) => {
  const root = path.resolve(__dirname, '..');
  const opsPath = require.resolve(path.join(root, 'src/db/repos/operationsRepo.js'));
  const runtimePath = require.resolve(path.join(root, 'src/db/runtime.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));

  const saved = new Map();
  for (const p of [opsPath, runtimePath, adapterPath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }
  t.after(() => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  const coreDbStub = {
    async all() {
      return [
        { key: 'attendance.enabled', value: '1' },
        { key: 'attendance.start_date', value: '2026-01-01' },
        { key: 'attendance.shift_start', value: '08:00' },
        { key: 'attendance.shift_end', value: '17:00' },
        { key: 'attendance.break_minutes', value: '60' },
        { key: 'attendance.tolerance_minutes', value: '30' },
      ];
    },
    async get() { return null; },
  };
  const workshopDbStub = {
    schema: 'cw',
    async all(sql) {
      if (/FROM cw\.mechanics/i.test(sql)) {
        return [
          { id: 1, name: 'Anura', active: true, left_date: null, worker_type: 'labour', salary_basis: 'daily', daily_rate: 3500, ot_rate: 500 },
          { id: 2, name: 'Malinga', active: true, left_date: null, worker_type: 'staff', salary_basis: 'daily', daily_rate: 4000, ot_rate: 600 },
        ];
      }
      if (/TO_CHAR\(work_date/i.test(sql)) {
        return [
          { mechanic_id: 1, status: 'present', ot_hours: 2 },
          { mechanic_id: 1, status: 'half_day', ot_hours: 0 },
          { mechanic_id: 2, status: 'present', ot_hours: 1.5 },
        ];
      }
      return [];
    },
    async get() { return null; },
  };

  require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true, exports: { clientName: 'postgres' } };
  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: { coreDb: () => coreDbStub, workshopDb: async () => workshopDbStub },
  };

  const ops = require(opsPath);
  const res = await ops.attendanceDay({ id: 1, username: 'admin', roles: ['admin'] }, '2026-12-16');
  const anura = res.rows.find((r) => r.name === 'Anura');
  assert.equal(anura.month_working_days, 1.5);
  assert.equal(anura.month_ot_hours, 2);
  assert.equal(anura.month_normal_wages, 5250);
  assert.equal(anura.month_ot_wages, 1000);
  assert.equal(anura.month_total_wages, 6250);

  const malinga = res.rows.find((r) => r.name === 'Malinga');
  assert.equal(malinga.month_working_days, 1);
  assert.equal(malinga.month_ot_hours, 1.5);
  assert.equal(malinga.month_total_wages, 4900);

  assert.equal(res.month_summary.labour_days, 1.5);
  assert.equal(res.month_summary.staff_days, 1);
  assert.equal(res.month_summary.total_ot_hours, 3.5);
  assert.equal(res.month_summary.total_ot_wages, 1900);
  assert.equal(res.month_summary.total_wages, 11150);
});

test('attendanceMonthGrid builds Staff & Labour 1..31 matrix with working days, OT, and wages', async (t) => {
  const root = path.resolve(__dirname, '..');
  const opsPath = require.resolve(path.join(root, 'src/db/repos/operationsRepo.js'));
  const runtimePath = require.resolve(path.join(root, 'src/db/runtime.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));

  const saved = new Map();
  for (const p of [opsPath, runtimePath, adapterPath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }
  t.after(() => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  const workshopDbStub = {
    schema: 'cw',
    async all(sql) {
      if (/FROM cw\.mechanics/i.test(sql)) {
        return [
          { id: 10, name: 'Malinga', active: true, worker_type: 'staff', designation: 'ME', salary_basis: 'daily', daily_rate: 4000, ot_rate: 600 },
          { id: 11, name: 'Anura', active: true, worker_type: 'labour', designation: 'M', salary_basis: 'daily', daily_rate: 3000, ot_rate: 500 },
        ];
      }
      if (/FROM cw\.mechanic_attendance/i.test(sql)) {
        return [
          { mechanic_id: 10, work_date: '2026-12-01', status: 'present', ot_hours: 2 },
          { mechanic_id: 10, work_date: '2026-12-02', status: 'half_day', ot_hours: 0 },
          { mechanic_id: 11, work_date: '2026-12-01', status: 'present', ot_hours: 1 },
          { mechanic_id: 11, work_date: '2026-12-02', status: 'absent', ot_hours: 0 },
        ];
      }
      if (/FROM cw\.job_labour/i.test(sql)) {
        return [
          { mechanic: 'Anura', hours: 10, amount: 4250 },
        ];
      }
      return [];
    },
    async get() { return null; },
  };

  require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true, exports: { clientName: 'postgres' } };
  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: { coreDb: () => ({ async all() { return []; }, async get() { return null; } }), workshopDb: async () => workshopDbStub },
  };

  const ops = require(opsPath);
  const grid = await ops.attendanceMonthGrid({ id: 1, username: 'admin', roles: ['admin'] }, '2026-12');
  assert.equal(grid.month, '2026-12');
  assert.equal(grid.days_in_month, 31);
  assert.equal(grid.rows.length, 2);

  const staff = grid.rows.find((r) => r.name === 'Malinga');
  assert.equal(staff.worker_type, 'staff');
  assert.equal(staff.designation, 'ME');
  assert.equal(staff.days['1'].status, 'present');
  assert.equal(staff.days['2'].status, 'half_day');
  assert.equal(staff.month_working_days, 1.5);
  assert.equal(staff.month_ot_hours, 2);
  assert.equal(staff.month_total_wages, 7200);

  const labour = grid.rows.find((r) => r.name === 'Anura');
  assert.equal(labour.worker_type, 'labour');
  assert.equal(labour.days['1'].status, 'present');
  assert.equal(labour.days['2'].status, 'absent');
  assert.equal(labour.month_working_days, 1);
  assert.equal(labour.month_total_wages, 3500);
  assert.equal(labour.month_workdone_hours, 10);
  assert.equal(labour.month_workdone_price, 4250);
  assert.equal(labour.month_variance, 750);

  assert.equal(grid.month_summary.staff_days, 1.5);
  assert.equal(grid.month_summary.staff_wages, 7200);
  assert.equal(grid.month_summary.labour_days, 1);
  assert.equal(grid.month_summary.labour_wages, 3500);
  assert.equal(grid.month_summary.labour_workdone_hours, 10);
  assert.equal(grid.month_summary.labour_workdone_price, 4250);
  assert.equal(grid.month_summary.total_wages, 10700);
});
