import type {
  AttendanceDayResponse,
  AttendanceSettings,
  FieldBoardResponse,
  FieldBreakdownResponse,
  FieldPlace,
  MechanicsKpiDetailResponse,
  MechanicsKpiResponse,
  WorkshopSessionsResponse,
} from '@workshopone/shared-types';
import { workshopMutate, workshopRequest } from './workshopClient';

// ---- Active Sessions (used by SessionsModal) ---------------------------------------------------

export const fetchWorkshopSessions = () => workshopRequest<WorkshopSessionsResponse>('/api/auth/sessions');

export const revokeWorkshopSession = (sessionId: string | number) =>
  workshopMutate<{ ok: boolean; current: boolean }>(`/api/auth/sessions/${sessionId}/revoke`);

export const revokeOtherWorkshopSessions = () =>
  workshopMutate<{ ok: boolean; ended: number }>('/api/auth/sessions/revoke-others');

// ---- Attendance --------------------------------------------------------------------------------

export const fetchAttendanceDay = (date: string) =>
  workshopRequest<AttendanceDayResponse>(`/api/attendance/day?date=${encodeURIComponent(date)}`);

export const saveAttendanceSettings = (settings: Partial<AttendanceSettings>) =>
  workshopRequest<AttendanceSettings>('/api/attendance/settings', {
    method: 'PUT',
    body: JSON.stringify(settings),
  });

export const saveAttendanceDay = (body: {
  date: string;
  rows: Array<{
    mechanic_id: number;
    status: string;
    time_in: string | null;
    time_out: string | null;
    break_minutes: number;
    note: string | null;
  }>;
}) =>
  workshopMutate<{ saved: number; day: AttendanceDayResponse }>('/api/attendance/day', {
    body: JSON.stringify(body),
  });

export const signoffAttendanceDay = (date: string) =>
  workshopMutate<AttendanceDayResponse>('/api/attendance/day/signoff', {
    body: JSON.stringify({ date }),
  });

export const unlockAttendanceDay = (date: string, reason: string) =>
  workshopMutate<AttendanceDayResponse>('/api/attendance/day/unlock', {
    body: JSON.stringify({ date, reason }),
  });

export const bookRestAttendance = (date: string, mechanicId: number) =>
  workshopMutate<{ id: number; job_no: string; hours: number; day: AttendanceDayResponse }>('/api/attendance/day/book-rest', {
    body: JSON.stringify({ date, mechanic_id: mechanicId }),
  });

// ---- Mechanics KPIs ----------------------------------------------------------------------------

export function fetchMechanicsKpi(params: { month?: string; workshopId?: string }) {
  const sp = new URLSearchParams();
  if (params.month) sp.set('month', params.month);
  if (params.workshopId) sp.set('workshop_id', params.workshopId);
  const qs = sp.toString();
  return workshopRequest<MechanicsKpiResponse>(`/api/daily-work/mechanics-kpi${qs ? `?${qs}` : ''}`);
}

export function fetchMechanicsKpiDetail(params: { mechanic: string; month?: string; workshopId?: string }) {
  const sp = new URLSearchParams();
  sp.set('mechanic', params.mechanic);
  if (params.month) sp.set('month', params.month);
  if (params.workshopId) sp.set('workshop_id', params.workshopId);
  return workshopRequest<MechanicsKpiDetailResponse>(`/api/daily-work/mechanics-kpi/detail?${sp.toString()}`);
}

export const updateDailyWorkOutsideCost = (id: number, outsideLabour: number) =>
  workshopRequest<{ ok: boolean }>(`/api/daily-work/${id}/outside-cost`, {
    method: 'PATCH',
    body: JSON.stringify({ outside_labour: outsideLabour }),
  });

// ---- Field Operations --------------------------------------------------------------------------

export const fetchFieldBoard = () => workshopRequest<FieldBoardResponse>('/api/field/board');

export const fetchFieldPlaces = () => workshopRequest<FieldPlace[]>('/api/field/places');

export const reportFieldBreakdown = (body: {
  asset_id: number;
  place?: string;
  location?: string;
  description: string;
}) =>
  workshopMutate<FieldBreakdownResponse>('/api/field/breakdown', {
    body: JSON.stringify(body),
  });

export const stampFieldJob = (jobId: number, step: 'arrived' | 'working') =>
  workshopMutate<Record<string, unknown>>(`/api/field/jobs/${jobId}/${step}`);
