import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { JobCardCreateResponse, JobCardDetail, JobCardListItem, JobRequestOption, JobStatus, TransitionResponse } from '@workshopone/shared-types';
import { workshopRequest } from './workshopClient';

export interface JobListParams { q?: string; status?: string; type?: string; asset_id?: number; project_id?: number; limit?: number; year?: number; month?: number }
export interface AssetOption { id: number; code: string; registration: string | null; ec_code: string | null; brand: string | null; type: string | null; status: string }
export interface WorkshopOption { id: number; name: string; code: string; active: number }
export function useWorkshops() { return useQuery({ queryKey: ['workshops', 'picker'], queryFn: async () => (await workshopRequest<{ workshops: WorkshopOption[] }>('/api/workshops')).workshops }); }
export const jobKeys = { all: ['job-cards'] as const, list: (params: JobListParams) => ['job-cards', 'list', params] as const, detail: (id: number) => ['job-cards', 'detail', id] as const, requests: ['job-cards', 'requests'] as const, inspections: (id: number) => ['job-cards', 'inspections', id] as const };
export function idempotencyKey(): string { return crypto.randomUUID(); }
export function useJobCards(params: JobListParams) { return useQuery({ queryKey: jobKeys.list(params), queryFn: () => workshopRequest<JobCardListItem[]>(`/api/jobs?${new URLSearchParams(Object.entries(params).filter(([, value]) => value != null && value !== '').map(([key, value]) => [key, String(value)]))}`) }); }
export function useJobCard(id: number) { return useQuery({ queryKey: jobKeys.detail(id), queryFn: () => workshopRequest<JobCardDetail>(`/api/jobs/${id}`), enabled: id > 0 }); }
export function useApprovedJobRequests() { return useQuery({ queryKey: jobKeys.requests, queryFn: () => workshopRequest<JobRequestOption[]>('/api/job-requests?limit=300') }); }
export function useAssetSearch(q: string) { return useQuery({ queryKey: ['assets', 'search', q], queryFn: () => workshopRequest<AssetOption[]>(`/api/assets/search?q=${encodeURIComponent(q)}&limit=15`), enabled: q.trim().length > 0 }); }
function useInvalidateJobs() {
  const client = useQueryClient();
  return async (id?: number) => {
    await client.invalidateQueries({ queryKey: jobKeys.all });
    await client.invalidateQueries({ queryKey: ['workshop-dashboard'] });
    await client.invalidateQueries({ queryKey: ['dashboard'] });
    if (id) { await client.invalidateQueries({ queryKey: jobKeys.detail(id) }); await client.invalidateQueries({ queryKey: jobKeys.inspections(id) }); }
  };
}
export function useCreateJobCard() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: (input: { job_request_id: number; workshop_id?: number; take_in?: boolean; idempotencyKey: string }) => {
    const { idempotencyKey: key, ...body } = input;
    return workshopRequest<JobCardCreateResponse>('/api/jobs', { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(body) });
  }, onSuccess: async (result) => invalidate(result.job.id) });
}
export function useUpdateJobCard() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ id, changes, key }: { id: number; changes: { description: string; type: string; asset_id: number | null; driver_name: string; contact_no: string; meter_reading: string }; key: string }) => workshopRequest<JobCardListItem>(`/api/jobs/${id}`, { method: 'PATCH', headers: { 'Idempotency-Key': key }, body: JSON.stringify(changes) }), onSuccess: async (_result, variables) => invalidate(variables.id) });
}
export function useTransitionJob() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ id, to, reason, key }: { id: number; to: JobStatus; reason?: string; key: string }) => workshopRequest<TransitionResponse>(`/api/jobs/${id}/transition`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ to, reason }) }), onSuccess: async (_result, variables) => invalidate(variables.id) });
}
export function useCloseJob() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ id, reason, key }: { id: number; reason?: string; key: string }) => workshopRequest<TransitionResponse>(`/api/jobs/${id}/transition`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ to: 'CLOSED', reason }) }), onSuccess: async (_result, variables) => invalidate(variables.id) });
}
export function useCloseJobOnDate() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ id, date, reason, key }: { id: number; date: string; reason?: string; key: string }) => workshopRequest<TransitionResponse>(`/api/jobs/${id}/close-on-date`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ date, reason }) }), onSuccess: async (_result, variables) => invalidate(variables.id) });
}
export function useRequestJobReopen() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ id, reason, key }: { id: number; reason: string; key: string }) => workshopRequest<{ id: number }>(`/api/jobs/${id}/reopen-request`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ reason }) }), onSuccess: async (_result, variables) => invalidate(variables.id) });
}
export function useReopenRequestDecision() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ rid, decision, note, key }: { rid: number; decision: 'approve' | 'refuse'; note?: string; jobId: number; key: string }) => workshopRequest<{ request: Record<string, unknown>; job: JobCardListItem }>(`/api/jobs/reopen-requests/${rid}/${decision}`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify({ note }) }), onSuccess: async (_result, variables) => invalidate(variables.jobId) });
}
export function useInspectionData(id: number) { return useQuery({ queryKey: jobKeys.inspections(id), queryFn: () => workshopRequest<NonNullable<JobCardDetail['inspections']>>(`/api/jobs/${id}/inspections`), enabled: id > 0 }); }
export function useUploadInspectionPhotos() {
  const invalidate = useInvalidateJobs();
  return useMutation({ mutationFn: ({ jobId, stage, section, files, caption, key }: { jobId: number; stage: 'BEFORE_WORK' | 'AFTER_WORK'; section: string; files: FileList; caption: string; key: string }) => {
    const data = new FormData();
    Array.from(files).forEach((file) => data.append('photos', file, file.name));
    if (caption) data.append('caption', caption);
    return workshopRequest<{ ok: boolean; photos: unknown[]; photo: unknown; inspections: NonNullable<JobCardDetail['inspections']> }>(`/api/jobs/${jobId}/inspections/${stage}/${section}/photos`, { method: 'POST', headers: { 'Idempotency-Key': key }, body: data });
  }, onSuccess: async (_result, variables) => invalidate(variables.jobId) });
}
