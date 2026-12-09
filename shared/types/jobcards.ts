export type JobStatus = 'REQUESTED' | 'APPROVED_TRANSPORT' | 'APPROVED_OPERATIONS' | 'IN_WORKSHOP' | 'IN_PROGRESS' | 'WORK_COMPLETE' | 'PARTIALLY_CLOSED' | 'CLOSED' | 'REJECTED';
export type JobType = 'repair' | 'service' | 'fabrication';

export interface JobCardListItem {
  id: number; job_no: string; type: JobType; severity: string | null; status: JobStatus; description: string | null;
  total_cost: number; material_cost: number; labour_cost: number; requested_at: string; closed_at: string | null; completed_at: string | null;
  asset_id: number | null; asset_code: string | null; asset_reg: string | null; asset_ec: string | null; project_name: string | null; read_only?: boolean;
  workshop_id?: number | null; workshop_code?: string | null; driver_name?: string | null; contact_no?: string | null; meter_reading?: string | null;
  field?: string | null; breakdown?: string | null; working_at?: string | null; site?: string | null;
}
export interface JobRequestOption {
  id: number; jr_no: string; req_date: string; asset_id: number | null; project_id: number | null; type: JobType; severity: string | null;
  description: string | null; approval_status: string; job_id: number | null; asset_code: string | null; asset_reg: string | null; asset_ec: string | null;
  project_name: string | null; job_no: string | null; workshop_code: string | null; driver_name?: string | null; contact_no?: string | null; meter_reading?: string | null;
}
export interface JobApproval { id: number; role: string; approver_id: number | null; signed_name?: string | null; decision: string; reason: string | null; created_at: string }
export interface JobPart { id: number; job_id: number; source_type: string; source_id: number | null; description: string; qty: number; unit_price: number | null; is_external_repair: number }
export interface JobDailyWork { id: number; job_id: number; work_date: string; mechanic: string | null; hours: number; description: string | null; is_external: number; external_value?: number | null }
export interface JobOilIssue { id: number; product_id: number; product_name: string; unit: string; qty: number; unit_price: number | null; txn_date: string }
export interface JobGeneralIssue { id: number; item_name: string; qty: number; unit_price: number | null; txn_date: string }
export interface JobCost { labour_cost: number; material_cost: number; outside_cost: number; oil_cost: number; general_cost: number; external_cost: number; field_cost: number; travel_cost: number; total_cost: number; other_cost?: number; labourLines: Array<{ mechanic: string; hours: number; rate: number | null; amount: number; work_date: string | null; travel?: boolean }> }
export interface ClosureReadiness { ready: boolean; missing: string[]; items: Array<{ kind: string; text: string }> }
export interface InspectionPhoto { id: number; inspection_id: number; job_card_id: number; stage: 'BEFORE_WORK' | 'AFTER_WORK'; section: string; file_path: string; image_url: string; file_name: string; mime_type: string; file_size: number; caption: string; uploaded_by_id: number | null; uploaded_by_name: string; created_at: string }
export interface InspectionSection { section: string; label: string; icon: string; hint: string; notes: string; notes_updated_at: string | null; notes_updated_by_name: string | null; photo_count: number; photos: InspectionPhoto[] }
export interface InspectionStage { key: 'BEFORE_WORK' | 'AFTER_WORK'; label: string; shortLabel: string; unlocked: boolean; canEdit: boolean; lockReason: string | null; status: 'LOCKED' | 'PENDING' | 'DONE'; statusLabel: string; photoCount: number; sectionsWithPhotos: number; totalSections: number; sections: Record<string, InspectionSection> }
export interface JobInspections { job_card_id: number; job_no: string; job_status: JobStatus; is_open: boolean; section_definitions: Array<{ key: string; label: string; icon: string; hint: string }>; stage_definitions: Array<{ key: string; label: string; shortLabel: string }>; stages: Record<'BEFORE_WORK' | 'AFTER_WORK', InspectionStage>; total_photos: number }
export interface JobCostSnapshot { id?: number; job_id: number; total_cost: number; labour_cost?: number; material_cost?: number; oil_cost?: number; general_cost?: number; external_cost?: number; created_at?: string }
export interface ReopenRequest { id: number; job_id: number; requested_by: number | null; requested_by_name: string | null; reason: string; status: string; decision_note: string | null; created_at: string }
export interface JobCardDetail {
  job: JobCardListItem & Record<string, unknown>; field: Record<string, unknown>; handovers: Array<Record<string, unknown>>; attended: Record<string, unknown>;
  approvals: JobApproval[]; dailyWork: JobDailyWork[]; parts: JobPart[]; mrnItems: Array<Record<string, unknown>>; unissued_shelf_parts: Array<Record<string, unknown>>;
  outsourcingRequests: Array<Record<string, unknown>>; hydraulicWork: Record<string, unknown> | null; labour: JobCost['labourLines']; labourStored: Array<Record<string, unknown>>;
  oilIssues: JobOilIssue[]; generalIssues: JobGeneralIssue[]; cost: JobCost; readiness: ClosureReadiness; snapshot: JobCostSnapshot | null; nextStates: JobStatus[];
  canReopen: boolean; partialCloseEnabled: boolean; reopenRequests: ReopenRequest[]; continues: { id: number; job_no: string; status: JobStatus } | null;
  continuedAs: Array<{ id: number; job_no: string; status: JobStatus }>; workRecorded: boolean; closeLimit: { ok: boolean; limit?: number; total?: number } | null;
  reopens: Array<Record<string, unknown>>; inspections: JobInspections;
}
export interface JobCardCreateResponse { job: JobCardListItem; request: { id: number; jr_no: string } }
export interface TransitionResponse extends JobCardListItem { nextStates: JobStatus[]; error?: string; missing?: ClosureReadiness['items'] }
