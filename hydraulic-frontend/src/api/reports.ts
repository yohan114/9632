import type {
  AssetTeardownResponse,
  CostByAssetRow,
  CostByProjectRow,
  CostBySourceRow,
  DailyProgressResponse,
  MonthlyCostSummaryResponse,
  StockVarianceRow,
  StuckJobReviewResponse,
} from '@workshopone/shared-types';
import { workshopRequest } from './workshopClient';

export const fetchCostByProject = () =>
  workshopRequest<CostByProjectRow[]>('/api/reports/cost/by-project');

export const fetchCostByAsset = () =>
  workshopRequest<CostByAssetRow[]>('/api/reports/cost/by-asset');

export const fetchCostBySource = () =>
  workshopRequest<CostBySourceRow[]>('/api/reports/cost/by-source');

export const fetchStockVariance = () =>
  workshopRequest<StockVarianceRow[]>('/api/reports/variance');

export const fetchMonthlyCosts = () =>
  workshopRequest<MonthlyCostSummaryResponse>('/api/reports/monthly');

export const fetchDailyProgress = (date: string) =>
  workshopRequest<DailyProgressResponse>(`/api/reports/daily-progress?date=${encodeURIComponent(date)}`);

export const fetchAssetTeardown = (assetId: number) =>
  workshopRequest<AssetTeardownResponse>(`/api/reports/teardown/asset/${assetId}`);

export const fetchStuckJobReview = () =>
  workshopRequest<StuckJobReviewResponse>('/api/jobs/review/stuck');

export const costByProjectXlsxUrl = '/api/reports/cost/by-project?format=xlsx';
export const costByAssetXlsxUrl = '/api/reports/cost/by-asset?format=xlsx';
export const costBySourceXlsxUrl = '/api/reports/cost/by-source?format=xlsx';
export const ongoingJobsXlsxUrl = '/api/reports/ongoing-jobs.xlsx';

export const monthlyCostXlsxUrl = (ym?: string) => {
  const ref = ym && /^\d{4}-\d{2}$/.test(ym) ? ym : new Date().toISOString().slice(0, 7);
  const [y, m] = ref.split('-').map(Number);
  return `/api/reports/monthly-cost.xlsx?year=${y}&month=${m}`;
};

export const jobCostSheetHtmlUrl = (jobId: number) =>
  `/api/reports/job/${jobId}/costsheet.html`;

export const dailyProgressPrintUrl = (date: string) =>
  `/api/reports/daily-progress/print.html?date=${encodeURIComponent(date)}`;

export const assetTeardownPrintUrl = (assetId: number) =>
  `/api/reports/teardown/asset/${assetId}/print.html`;
