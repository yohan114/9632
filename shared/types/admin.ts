export interface AdminUserRow {
  id: number;
  username: string;
  full_name: string | null;
  active: number;
  created_at?: string | null;
  mfa_enabled?: number;
  workshop_id?: number | null;
  access_until?: string | null;
  project_id?: number | null;
  bulk_tank_id?: string | null;
  hide_stock?: boolean;
  fuel_role?: string | null;
  roles: string[];
}

export interface AdminRoleRow {
  name: string;
  label: string;
  description: string | null;
  is_system: boolean;
  active: boolean;
  require_mfa: boolean;
  locked: boolean;
  users: number;
  caps: string[];
  incomplete?: boolean;
  incomplete_reason?: string | null;
}

export interface AdminRolesResponse {
  roles: AdminRoleRow[];
  active_admins: number;
}

export interface CapabilityItem {
  key: string;
  module: string;
  label: string;
  needs?: string[];
  section: string;
  actvt: string;
  domain: string;
  dualAuth: boolean;
}

export interface CapabilitiesResponse {
  domains: Array<{ id: string; name: string; icon?: string; description?: string }>;
  sections: Array<{ id: string; name: string; domain: string; description?: string }>;
  capabilities: CapabilityItem[];
  modules: Array<{ key: string; label: string }>;
  roles: AdminRoleRow[];
}

export interface ApprovalLimitKind {
  key: string;
  label: string;
  measure: string;
}

export interface ApprovalLimitRoleRow {
  name: string;
  label: string;
  active: boolean;
  gives: Record<string, boolean>;
  limits: Record<string, number | null | undefined>;
}

export interface ApprovalLimitsResponse {
  kinds: ApprovalLimitKind[];
  roles: ApprovalLimitRoleRow[];
}

export interface StandInDelegation {
  id: number;
  granter_id: number;
  stand_in_id: number;
  start_date: string;
  end_date: string;
  reason: string;
  status: string;
  granter_username?: string;
  granter_full_name?: string | null;
  stand_in_username?: string;
  stand_in_full_name?: string | null;
  revoked_at?: string | null;
  revoke_reason?: string | null;
  created_at?: string;
}

export interface StandInsResponse {
  delegations: StandInDelegation[];
}

export interface DualAuthRequestRow {
  id: number;
  operation_type: string;
  entity_type: string;
  entity_id: number;
  requested_by: number;
  requested_by_username?: string;
  requested_at: string;
  reason?: string | null;
  status: string;
}

export interface DualAuthPendingResponse {
  total: number;
  requests: DualAuthRequestRow[];
}

export interface DualAuthIntegrityResponse {
  ok: boolean;
  total?: number;
  verified?: number;
  message?: string;
}

export interface MfaStatusResponse {
  enabled: boolean;
  required: boolean;
  setupRequired: boolean;
  recoveryCodesLeft: number;
}

export interface MfaSetupResponse {
  secret: string;
  grouped: string;
  uri: string;
}

export interface MfaEnableResponse {
  ok: boolean;
  recoveryCodes: string[];
  otherSessionsEnded: number;
}

export interface WorkshopSessionRow {
  id: number;
  device: string;
  ip: string | null;
  signed_in_at: string;
  last_active_at: string;
  expires_at: string;
  second_factor: boolean;
  current: boolean;
}

export interface WorkshopSessionsResponse {
  sessions: WorkshopSessionRow[];
  policy: {
    idleMinutes: number;
    ttlHours: number;
  };
}

export interface AuditLogEntry {
  id: number;
  user_id: number | null;
  username: string;
  full_name: string;
  workshop_name: string;
  entity: string;
  entity_id: number | null;
  action: string;
  reason: string;
  has_changes: boolean;
  changes_summary: string;
  created_at: string;
}

export interface AuditLogsResponse {
  logs: AuditLogEntry[];
  can_view_all: boolean;
  can_export_all: boolean;
  pagination: {
    total: number;
    limit: number;
    offset: number;
    pages: number;
    currentPage: number;
  };
  filterOptions: {
    entities: string[];
    actions: string[];
    actors: Array<{ id: number; username: string; full_name?: string | null }>;
  };
}

export interface SecurityPostureBackup {
  ok: boolean;
  snapshot_stale: boolean;
  verify_overdue: boolean;
  snapshot_count: number;
  total_mb?: number;
  interval_minutes?: number;
  retention?: number;
  last_snapshot_at?: string | null;
  last_verified_at?: string | null;
  backup_dir?: string;
}

export interface SecurityPostureSummary {
  total_users: number;
  active_users: number;
  inactive_users: number;
  active_admins: number;
  mfa_enrolled_users: number;
  mfa_enrolled_pct: number;
  privileged_active_users: number;
  privileged_mfa_enrolled: number;
  must_change_password_count: number;
  dormant_accounts_count: number;
  default_seed_active_count: number;
  expired_access_count: number;
  active_sessions_total: number;
  actor_mfa_enabled: boolean;
}

export interface SecurityPostureResponse {
  generated_at: string;
  privileged_roles: string[];
  summary: SecurityPostureSummary;
  backup: SecurityPostureBackup;
}

export interface WorkshopRow {
  id: number;
  code: string;
  name: string;
  place?: string | null;
  is_default?: number;
  active: number;
}

export interface WorkshopsResponse {
  workshops: WorkshopRow[];
  multi: boolean;
  default_id: number | null;
  mine: WorkshopRow | null;
  separate: boolean;
  separate_in_force: boolean;
  sees_all: boolean;
}

export interface AttendanceSettings {
  enabled: boolean;
  start_date: string | null;
  shift_start: string;
  shift_end: string;
  break_minutes: number;
  tolerance_minutes: number;
}

export interface AttendanceEntry {
  id: number;
  status: string;
  time_in: string | null;
  time_out: string | null;
  break_minutes: number;
  note: string | null;
  unbooked_reason: string | null;
  recorded_by?: number | null;
  updated_at?: string | null;
}

export interface AttendanceBookedLine {
  id: number;
  job_id: number;
  job_no: string;
  hours: number;
  description: string;
}

export interface AttendanceDayRow {
  mechanic_id: number;
  name: string;
  active: boolean;
  attendance: AttendanceEntry | null;
  lines: AttendanceBookedLine[];
  worked_hours: number | null;
  booked_hours: number;
  diff_hours: number | null;
  tally: string;
  tally_label: string;
  tone: string;
  red: boolean;
}

export interface AttendanceDayResponse {
  date: string;
  workshop_id: number | null;
  enabled: boolean;
  settings: AttendanceSettings;
  today: string;
  before_start: boolean;
  locked: boolean;
  signoff: {
    signed_by?: string | null;
    signed_at?: string | null;
    unlocked_by?: string | null;
    unlocked_at?: string | null;
    unlock_reason?: string | null;
  } | null;
  rows: AttendanceDayRow[];
  unmatched: Array<{ name: string; hours: number; lines: AttendanceBookedLine[] }>;
  counts: Record<string, number>;
  red_count: number;
  totals: {
    worked_hours: number;
    booked_hours: number;
    unmatched_hours: number;
  };
  can: {
    edit: boolean;
    edit_reason: string | null;
    signoff: boolean;
    unlock: boolean;
    book_rest: boolean;
    settings: boolean;
  };
}

export interface MechanicsKpiScorecardRow {
  mechanic: string;
  status?: string;
  active: boolean;
  workshop_id?: number | null;
  workshop_name?: string | null;
  hourly_rate: number | null;
  regular_hours: number;
  travel_hours: number;
  service_hours: number;
  repair_hours: number;
  fabrication_hours: number;
  total_hours: number;
  attended_hours: number | null;
  utilisation: number | null;
  internal_cost: number;
  outside_cost: number;
  net_savings: number;
  roi_ratio: number;
  effective_value_per_hr: number;
  entries_count: number;
  priced_entries_count: number;
  unpriced_entries_count: number;
  coverage_pct: number;
  jobs_count: number;
  vehicles_count: number;
}

export interface MechanicsKpiSummary {
  mechanics_count: number;
  entries_count: number;
  priced_entries_count: number;
  unpriced_entries_count: number;
  coverage_pct: number;
  total_hours: number;
  regular_hours: number;
  travel_hours: number;
  service_hours: number;
  repair_hours: number;
  fabrication_hours: number;
  total_internal_cost: number;
  total_outside_cost: number;
  net_savings: number;
  roi_ratio: number;
  avg_value_per_hr: number;
  avg_wage_per_hr: number;
  distinct_jobs_count: number;
  distinct_vehicles_count: number;
}

export interface MechanicsKpiResponse {
  month: string | null;
  from: string;
  to: string;
  period_label: string;
  available_months: Array<{ month: string; label: string }>;
  workshops: Array<{ id: number; code: string; name: string }>;
  summary: MechanicsKpiSummary;
  mechanics: MechanicsKpiScorecardRow[];
}

export interface MechanicsKpiDetailLine {
  id: number;
  work_date: string;
  job_id: number;
  job_no: string;
  asset_id: number | null;
  vehicle: string;
  description: string;
  crew: string;
  travel: boolean;
  hours: number;
  hourly_rate: number;
  internal_cost: number;
  line_outside_cost: number;
  attributed_outside_cost: number;
  net_saving: number;
  work_type: string;
}

export interface MechanicsKpiDetailResponse {
  mechanic: string;
  hourly_rate: number | null;
  lines_count: number;
  lines: MechanicsKpiDetailLine[];
}

export interface FieldPlace {
  key: string;
  label: string;
  kind?: string;
}

export interface FieldBoardJob {
  id: number;
  job_no: string;
  asset_id: number | null;
  asset_code?: string | null;
  registration?: string | null;
  status: string;
  description: string;
  field_place?: string | null;
  field_location?: string | null;
  reported_at?: string | null;
  arrived_at?: string | null;
  working_at?: string | null;
  down: boolean;
  down_hours: number | null;
  response_hours: number | null;
  downtime_hours: number | null;
}

export interface FieldBoardResponse {
  rows: FieldBoardJob[];
  down: number;
  settings: { km_rate: number | null };
}

export interface FieldBreakdownResponse {
  job: {
    id: number;
    job_no: string;
    asset_id: number;
    status: string;
    description: string;
  };
  field: {
    field: boolean;
    breakdown: boolean;
    place: string | null;
    location: string | null;
    reported_at: string | null;
  };
}
