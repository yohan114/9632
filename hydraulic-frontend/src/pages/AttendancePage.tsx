import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Lock, Unlock } from 'lucide-react';
import type { AttendanceDayRow } from '@workshopone/shared-types';
import {
  bookRestAttendance,
  fetchAttendanceDay,
  saveAttendanceDay,
  saveAttendanceSettings,
  signoffAttendanceDay,
  unlockAttendanceDay,
} from '../api/admin';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';
import { notify } from '../utils/notify';

interface EditableRow {
  mechanic_id: number;
  status: string;
  time_in: string;
  time_out: string;
  break_minutes: number;
  note: string;
}

function rowDefaults(row: AttendanceDayRow, shiftStart: string, shiftEnd: string, breakMin: number): EditableRow {
  return {
    mechanic_id: row.mechanic_id,
    status: row.attendance?.status || 'present',
    time_in: row.attendance?.time_in || shiftStart,
    time_out: row.attendance?.time_out || shiftEnd,
    break_minutes: row.attendance?.break_minutes ?? breakMin,
    note: row.attendance?.note || '',
  };
}

export const AttendancePage: React.FC = () => {
  const { me, role } = useUnifiedAuth();
  const queryClient = useQueryClient();
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [edits, setEdits] = useState<Record<number, EditableRow>>({});
  const [unlockReason, setUnlockReason] = useState('');

  const hasAccess =
    role === 'admin' ||
    role === 'ops' ||
    role === 'mech' ||
    role === 'asst' ||
    Boolean(me?.caps?.some((c) => c.startsWith('dailywork.') || c.startsWith('attendance.')));

  const dayQuery = useQuery({
    queryKey: ['attendance', 'day', date],
    queryFn: () => fetchAttendanceDay(date),
    enabled: hasAccess,
  });

  useEffect(() => {
    const day = dayQuery.data;
    if (!day) return;
    const next: Record<number, EditableRow> = {};
    for (const r of day.rows) {
      next[r.mechanic_id] = rowDefaults(r, day.settings.shift_start, day.settings.shift_end, day.settings.break_minutes);
    }
    setEdits(next);
  }, [dayQuery.data]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['attendance', 'day', date] });

  const enableMut = useMutation({
    mutationFn: () => saveAttendanceSettings({ enabled: true, start_date: date }),
    onSuccess: () => {
      notify('Attendance tracking enabled');
      void invalidate();
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const saveMut = useMutation({
    mutationFn: () =>
      saveAttendanceDay({
        date,
        rows: Object.values(edits).map((r) => ({
          mechanic_id: r.mechanic_id,
          status: r.status,
          time_in: r.status === 'absent' || r.status === 'leave' || r.status === 'holiday' ? null : r.time_in || null,
          time_out: r.status === 'absent' || r.status === 'leave' || r.status === 'holiday' ? null : r.time_out || null,
          break_minutes: Number(r.break_minutes) || 0,
          note: r.note.trim() || null,
        })),
      }),
    onSuccess: (res) => {
      notify(`Saved ${res.saved} attendance change(s)`);
      void invalidate();
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const signoffMut = useMutation({
    mutationFn: () => signoffAttendanceDay(date),
    onSuccess: () => {
      notify(`Signed off ${date}`);
      void invalidate();
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const unlockMut = useMutation({
    mutationFn: () => unlockAttendanceDay(date, unlockReason.trim()),
    onSuccess: () => {
      notify(`Unlocked ${date}`);
      setUnlockReason('');
      void invalidate();
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  const bookRestMut = useMutation({
    mutationFn: (mechanicId: number) => bookRestAttendance(date, mechanicId),
    onSuccess: (res) => {
      notify(`Booked ${res.hours}h to ${res.job_no}`);
      void invalidate();
    },
    onError: (err: Error) => notify(err.message, 'err'),
  });

  if (!hasAccess) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-white p-8 text-center dark:border-amber-900 dark:bg-slate-900">
        <p className="font-semibold">Access Restricted</p>
        <p className="mt-1 text-sm text-slate-500">Your role does not have Daily Work / Attendance access.</p>
      </div>
    );
  }

  const day = dayQuery.data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div>
          <h2 className="text-lg font-semibold">Workshop Mechanic Attendance</h2>
          <p className="text-xs text-slate-500">Daily shift clock-in/out reconciled against booked Daily Work hours.</p>
        </div>
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="rounded-xl border border-slate-300 px-3 py-2 text-sm dark:border-slate-700 dark:bg-slate-950"
        />
      </div>

      {dayQuery.isLoading && <p className="text-sm text-slate-500">Loading attendance…</p>}
      {dayQuery.error && <p role="alert" className="text-sm text-red-600">{dayQuery.error.message}</p>}

      {day && !day.enabled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm dark:border-amber-900 dark:bg-amber-950">
          <span>Attendance tracking is currently switched off.</span>
          {day.can.settings && (
            <button type="button" onClick={() => enableMut.mutate()} className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white">
              Enable Attendance
            </button>
          )}
        </div>
      )}

      {day && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Worked Hours</div>
              <div className="mt-1 text-2xl font-bold">{day.totals.worked_hours} h</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Booked Hours</div>
              <div className="mt-1 text-2xl font-bold">{day.totals.booked_hours} h</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Red Flags</div>
              <div className={`mt-1 text-2xl font-bold ${day.red_count > 0 ? 'text-red-600' : 'text-emerald-600'}`}>{day.red_count}</div>
            </div>
            <div className="rounded-2xl border bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
              <div className="text-xs text-slate-500">Day Status</div>
              <div className="mt-1 flex items-center gap-1.5 text-base font-semibold">
                {day.locked ? <Lock className="h-4 w-4 text-amber-600" /> : <CheckCircle2 className="h-4 w-4 text-emerald-600" />}
                <span>{day.locked ? 'Signed Off (Locked)' : 'Open'}</span>
              </div>
            </div>
          </div>

          <section className="space-y-4 rounded-2xl border bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b text-xs uppercase text-slate-500 dark:border-slate-800">
                  <tr>
                    <th className="py-2 pr-3">Mechanic</th>
                    <th className="py-2 pr-3">Status</th>
                    <th className="py-2 pr-3">In</th>
                    <th className="py-2 pr-3">Out</th>
                    <th className="py-2 pr-3">Break (m)</th>
                    <th className="py-2 pr-3">Booked</th>
                    <th className="py-2 pr-3">Tally</th>
                    <th className="py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y dark:divide-slate-800">
                  {day.rows.map((r) => {
                    const rowEdit = edits[r.mechanic_id] || rowDefaults(r, day.settings.shift_start, day.settings.shift_end, day.settings.break_minutes);
                    const disabled = !day.can.edit;
                    const off = ['absent', 'leave', 'holiday'].includes(rowEdit.status);
                    return (
                      <tr key={r.mechanic_id}>
                        <td className="py-2 pr-3 font-medium">{r.name}</td>
                        <td className="py-2 pr-3">
                          <select
                            disabled={disabled}
                            value={rowEdit.status}
                            onChange={(e) => setEdits((p) => ({ ...p, [r.mechanic_id]: { ...rowEdit, status: e.target.value } }))}
                            className="rounded-lg border px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                          >
                            <option value="present">Present</option>
                            <option value="half_day">Half day</option>
                            <option value="absent">Absent</option>
                            <option value="leave">Leave</option>
                            <option value="holiday">Holiday</option>
                          </select>
                        </td>
                        <td className="py-2 pr-3">
                          <input
                            type="time"
                            disabled={disabled || off}
                            value={rowEdit.time_in}
                            onChange={(e) => setEdits((p) => ({ ...p, [r.mechanic_id]: { ...rowEdit, time_in: e.target.value } }))}
                            className="rounded-lg border px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                          />
                        </td>
                        <td className="py-2 pr-3">
                          <input
                            type="time"
                            disabled={disabled || off}
                            value={rowEdit.time_out}
                            onChange={(e) => setEdits((p) => ({ ...p, [r.mechanic_id]: { ...rowEdit, time_out: e.target.value } }))}
                            className="rounded-lg border px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                          />
                        </td>
                        <td className="py-2 pr-3">
                          <input
                            type="number"
                            min={0}
                            max={600}
                            disabled={disabled || off}
                            value={rowEdit.break_minutes}
                            onChange={(e) => setEdits((p) => ({ ...p, [r.mechanic_id]: { ...rowEdit, break_minutes: Number(e.target.value) } }))}
                            className="w-16 rounded-lg border px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-950"
                          />
                        </td>
                        <td className="py-2 pr-3 font-mono text-xs">{r.booked_hours} h</td>
                        <td className="py-2 pr-3">
                          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${r.red ? 'bg-red-100 text-red-700' : r.tally === 'matched' ? 'bg-emerald-100 text-emerald-700' : 'bg-amber-100 text-amber-800'}`}>
                            {r.tally_label}
                          </span>
                        </td>
                        <td className="py-2 text-right">
                          {r.tally === 'unbooked' && day.can.book_rest && (
                            <button type="button" onClick={() => bookRestMut.mutate(r.mechanic_id)} className="rounded-lg border px-2 py-1 text-xs font-medium hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
                              Book Rest ({r.diff_hours}h)
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4 dark:border-slate-800">
              <div className="text-xs text-slate-500">{day.can.edit_reason || 'Ready to record attendance.'}</div>
              <div className="flex flex-wrap items-center gap-2">
                {day.can.edit && (
                  <button type="button" disabled={saveMut.isPending} onClick={() => saveMut.mutate()} className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white">
                    {saveMut.isPending ? 'Saving…' : 'Save Attendance'}
                  </button>
                )}
                {day.can.signoff && !day.locked && (
                  <button type="button" disabled={signoffMut.isPending} onClick={() => signoffMut.mutate()} className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white">
                    Sign Off Day
                  </button>
                )}
                {day.can.unlock && day.locked && (
                  <div className="flex items-center gap-2">
                    <input value={unlockReason} onChange={(e) => setUnlockReason(e.target.value)} placeholder="Unlock reason…" className="rounded-lg border px-2.5 py-1.5 text-xs dark:border-slate-700 dark:bg-slate-950" />
                    <button type="button" disabled={!unlockReason.trim() || unlockMut.isPending} onClick={() => unlockMut.mutate()} className="inline-flex items-center gap-1 rounded-xl border border-amber-300 px-3 py-1.5 text-xs font-semibold text-amber-700">
                      <Unlock className="h-3.5 w-3.5" /> Unlock
                    </button>
                  </div>
                )}
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
};
