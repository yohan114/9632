export interface CostByProjectRow {
  project_id: number | null;
  project_code?: string;
  project_name?: string;
  project?: string;
  labour: number;
  material: number;
  oil: number;
  general: number;
  external: number;
  other?: number;
  total: number;
}

export interface CostByAssetRow {
  asset_id: number | null;
  asset_code: string | null;
  labour: number;
  material: number;
  oil: number;
  general: number;
  external: number;
  other: number;
  total: number;
  job_count: number;
}

export interface CostBySourceRow {
  purchase_source: string;
  total: number;
  lines: number;
}

export interface StockVarianceRow {
  id: number;
  product: string;
  period: string;
  book_qty: number;
  counted_qty: number;
  variance: number;
}

export interface MonthlyRollupRow {
  month: string;
  labour: number;
  head_office: number;
  local_purchase: number;
  oil: number;
  jobs: number;
  service: number;
  total: number;
}

export interface MonthlyCostSummaryResponse {
  this_month: MonthlyRollupRow;
  months: MonthlyRollupRow[];
}

export interface DailyProgressJobRow {
  id: number;
  job_no: string;
  asset_code?: string | null;
  asset_reg?: string | null;
  asset_ec?: string | null;
  status?: string;
  hours: number;
  labour: number;
  material: number;
  oil: number;
  external: number;
  mechanics: string[];
}

export interface DailyProgressResponse {
  date: string;
  workshop_id: number | null;
  jobs: DailyProgressJobRow[];
  totals: {
    jobs: number;
    hours: number;
    labour: number;
    external: number;
    material: number;
    oil: number;
    opened: number;
    closed: number;
    pending: number;
    open_total: number;
    requested: number;
    received: number;
    received_value: number;
    received_unpriced: number;
    grand: number;
  };
}

export interface AssetTeardownResponse {
  asset: {
    id: number;
    code: string;
    registration?: string | null;
    ec_code?: string | null;
    brand?: string | null;
    type?: string | null;
  };
  buckets: {
    labour?: number;
    material?: number;
    oil?: number;
    general?: number;
    external?: number;
    other?: number;
    hydraulic_hose: number;
    hydraulic_hose_pending: number;
    total: number;
  };
  jobs: Array<{
    id: number;
    job_no: string;
    type: string;
    status: string;
    requested_at?: string | null;
    labour_cost: number;
    material_cost: number;
    oil_cost: number;
    external_cost: number;
    total_cost: number;
    workshop_name?: string | null;
  }>;
  parts: Array<{
    description: string;
    lines: number;
    value: number;
  }>;
  mechanics: Array<{
    mechanic: string;
    hours: number;
    amount: number;
  }>;
  workshop_id?: number | null;
}

export interface StuckJobReviewCard {
  id: number;
  job_no: string;
  asset_code?: string | null;
  description?: string | null;
  status: string;
  requested_at?: string | null;
  suggestion: string;
  reason?: string;
  preselected?: boolean;
  close_date?: string | null;
}

export interface StuckJobReviewResponse {
  cards: StuckJobReviewCard[];
  counts?: Record<string, number>;
}
