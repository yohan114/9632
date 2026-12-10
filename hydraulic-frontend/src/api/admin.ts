import type {
  AdminRoleRow,
  AdminRolesResponse,
  AdminUserRow,
  ApprovalLimitsResponse,
  AttendanceDayResponse,
  AttendanceSettings,
  AuditLogsResponse,
  CapabilitiesResponse,
  DualAuthIntegrityResponse,
  DualAuthPendingResponse,
  FieldBoardResponse,
  FieldBreakdownResponse,
  FieldPlace,
  MechanicsKpiDetailResponse,
  MechanicsKpiResponse,
  MfaEnableResponse,
  MfaSetupResponse,
  MfaStatusResponse,
  SecurityPostureResponse,
  StandInDelegation,
  StandInsResponse,
  WorkshopsResponse,
  WorkshopSessionsResponse,
} from '@workshopone/shared-types';
import { workshopRequest } from './workshopClient';

function idempotencyHeaders(): Record<string, string> {
  const key = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `wo-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return { 'Idempotency-Key': key };
}

// ---- Users & Roles -----------------------------------------------------------------------------

export const fetchUsers = () => workshopRequest<AdminUserRow[]>('/api/users');

export const createUser = (body: {
  username: string;
  password: string;
  full_name?: string;
  roles: string[];
}) =>
  workshopRequest<AdminUserRow>('/api/users', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify(body),
  });

export const updateUser = (id: number, body: { active?: boolean; full_name?: string }) =>
  workshopRequest<AdminUserRow>(`/api/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

export const setUserRoles = (id: number, roles: string[]) =>
  workshopRequest<AdminUserRow>(`/api/users/${id}/roles`, {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ roles }),
  });

export const resetUserMfa = (id: number) =>
  workshopRequest<{ ok: boolean }>(`/api/users/${id}/mfa-reset`, {
    method: 'POST',
    headers: idempotencyHeaders(),
  });

export const fetchRoles = () => workshopRequest<AdminRolesResponse>('/api/access/roles');

export const createRole = (body: { label: string; description?: string; clone_from?: string | null }) =>
  workshopRequest<AdminRoleRow>('/api/access/roles', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify(body),
  });

export const updateRole = (name: string, body: { require_mfa?: boolean; active?: boolean; label?: string; description?: string }) =>
  workshopRequest<AdminRoleRow>(`/api/access/roles/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });

export const fetchCapabilities = () => workshopRequest<CapabilitiesResponse>('/api/access/capabilities');

export const toggleRoleCapability = (role: string, capability: string, granted: boolean) =>
  workshopRequest<AdminRoleRow>('/api/access/capabilities', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ role, capability, granted }),
  });

// ---- Approval Limits, Stand-Ins & Dual Auth ----------------------------------------------------

export const fetchApprovalLimits = () => workshopRequest<ApprovalLimitsResponse>('/api/access/approval-limits');

export const saveApprovalLimit = (body: { role: string; kind: string; max_amount: number | null }) =>
  workshopRequest<ApprovalLimitsResponse>('/api/access/approval-limits', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export const fetchStandIns = () => workshopRequest<StandInsResponse>('/api/access/stand-ins');

export const createStandIn = (body: {
  granter_id: number;
  stand_in_id: number;
  start_date: string;
  end_date: string;
  reason: string;
}) =>
  workshopRequest<StandInDelegation>('/api/access/stand-ins', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify(body),
  });

export const revokeStandIn = (id: number, reason: string) =>
  workshopRequest<StandInDelegation>(`/api/access/stand-ins/${id}/revoke`, {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ reason }),
  });

export const fetchDualAuthPending = () => workshopRequest<DualAuthPendingResponse>('/api/dual-auth/pending');

export const approveDualAuth = (id: number, note?: string) =>
  workshopRequest<{ ok: boolean; message: string }>(`/api/dual-auth/${id}/approve`, {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ note: note || '' }),
  });

export const rejectDualAuth = (id: number, note?: string) =>
  workshopRequest<{ ok: boolean; message: string }>(`/api/dual-auth/${id}/reject`, {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ note: note || '' }),
  });

export const fetchDualAuthIntegrity = () => workshopRequest<DualAuthIntegrityResponse>('/api/dual-auth/integrity');

// ---- MFA & Sessions ----------------------------------------------------------------------------

export const fetchMfaStatus = () => workshopRequest<MfaStatusResponse>('/api/auth/mfa');

export const setupMfa = () =>
  workshopRequest<MfaSetupResponse>('/api/auth/mfa/setup', {
    method: 'POST',
    headers: idempotencyHeaders(),
  });

export const enableMfa = (code: string) =>
  workshopRequest<MfaEnableResponse>('/api/auth/mfa/enable', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ code }),
  });

export const disableMfa = (password: string, code: string) =>
  workshopRequest<{ ok: boolean }>('/api/auth/mfa/disable', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ password, code }),
  });

export const fetchWorkshopSessions = () => workshopRequest<WorkshopSessionsResponse>('/api/auth/sessions');

export const revokeWorkshopSession = (sessionId: string | number) =>
  workshopRequest<{ ok: boolean; current: boolean }>(`/api/auth/sessions/${sessionId}/revoke`, {
    method: 'POST',
    headers: idempotencyHeaders(),
  });

export const revokeOtherWorkshopSessions = () =>
  workshopRequest<{ ok: boolean; ended: number }>('/api/auth/sessions/revoke-others', {
    method: 'POST',
    headers: idempotencyHeaders(),
  });

// ---- Audit Logs, Security Posture & Workshops --------------------------------------------------

export interface AuditLogFilters {
  userId?: string;
  entity?: string;
  action?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export function fetchAuditLogs(filters: AuditLogFilters) {
  const sp = new URLSearchParams();
  if (filters.userId) sp.set('userId', filters.userId);
  if (filters.entity && filters.entity !== 'all') sp.set('entity', filters.entity);
  if (filters.action && filters.action !== 'all') sp.set('action', filters.action);
  if (filters.dateFrom) sp.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) sp.set('dateTo', filters.dateTo);
  if (filters.search) sp.set('search', filters.search);
  sp.set('limit', String(filters.limit ?? 50));
  sp.set('offset', String(filters.offset ?? 0));
  return workshopRequest<AuditLogsResponse>(`/api/audit-logs?${sp.toString()}`);
}

export const fetchSecurityPosture = () => workshopRequest<SecurityPostureResponse>('/api/access/security-posture');

export const runVerifiedBackup = () =>
  workshopRequest<{ ok: boolean; verified?: boolean; path?: string; message?: string }>('/api/access/security-posture/backup-verify', {
    method: 'POST',
    headers: idempotencyHeaders(),
  });

export const fetchWorkshops = () => workshopRequest<WorkshopsResponse>('/api/workshops');

export const setWorkshopsSeparate = (on: boolean) =>
  workshopRequest<{ separate: boolean; separate_in_force: boolean }>('/api/workshops/separate', {
    method: 'PUT',
    body: JSON.stringify({ on }),
  });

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
  workshopRequest<{ saved: number; day: AttendanceDayResponse }>('/api/attendance/day', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify(body),
  });

export const signoffAttendanceDay = (date: string) =>
  workshopRequest<AttendanceDayResponse>('/api/attendance/day/signoff', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ date }),
  });

export const unlockAttendanceDay = (date: string, reason: string) =>
  workshopRequest<AttendanceDayResponse>('/api/attendance/day/unlock', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify({ date, reason }),
  });

export const bookRestAttendance = (date: string, mechanicId: number) =>
  workshopRequest<{ id: number; job_no: string; hours: number; day: AttendanceDayResponse }>('/api/attendance/day/book-rest', {
    method: 'POST',
    headers: idempotencyHeaders(),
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
  workshopRequest<FieldBreakdownResponse>('/api/field/breakdown', {
    method: 'POST',
    headers: idempotencyHeaders(),
    body: JSON.stringify(body),
  });

export const stampFieldJob = (jobId: number, step: 'arrived' | 'working') =>
  workshopRequest<Record<string, unknown>>(`/api/field/jobs/${jobId}/${step}`, {
    method: 'POST',
    headers: idempotencyHeaders(),
  });
