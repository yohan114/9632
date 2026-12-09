export interface DashboardJobStatus {
  status: string;
  count: number;
}

export interface AwaitingPriceJob {
  id: number;
  job_no: string;
  asset_code: string | null;
  missing_count: number;
}

export interface LowStockLubricant {
  id: number;
  name: string;
  unit: string | null;
  balance: number;
  reorder_level: number;
}

export interface BatteryWarrantyAlert {
  serial_no: string;
  warranty_date: string;
  asset_code: string | null;
}

export interface ProjectMonthCost {
  project: string;
  total: number;
}

export interface HomeDashboardDto {
  jobs_by_status: DashboardJobStatus[];
  awaiting_price: AwaitingPriceJob[];
  low_stock_oil: LowStockLubricant[];
  batteries_warranty: BatteryWarrantyAlert[];
  month_cost_by_project: ProjectMonthCost[];
  open_jobs_count: number | null;
  closed_this_month_count: number | null;
  needs_attention: NeedsAttentionSummary;
}

export interface NeedsAttentionSummary {
  service_due?: number;
  unusual_consumption?: number;
  duplicate_mrn?: number;
  grn_price_spikes?: number;
  integrity_issues?: number;
  vehicle_conflicts?: number;
}

export interface ServiceDueAlert {
  asset_id: number;
  asset_code: string;
  machine_label: string;
  project: string | null;
  running_hours: number;
  interval_hours: number;
  due: boolean;
  overdue_by: number;
  hours_remaining: number;
  expected_cost: number | null;
}

export interface UnusualConsumptionAlert {
  asset_code: string;
  product_name: string;
  unit: string;
  recent_qty: number;
  recent_rate: number;
  baseline_rate: number;
  ratio: number;
}

export interface DuplicateMrnAlert {
  duplicate_numbers: Array<{ mrn_no: string; c: number }>;
  likely_double_entries: Array<{ asset_code: string | null; description: string; qty: number; req_date: string; c: number; mrn_nos: string }>;
}

export interface GrnPriceSpikeAlert {
  grn_id: number;
  item: string;
  unit_price: number;
  baseline_avg: number;
  ratio: number;
}

export interface IntegrityAlert {
  count: number;
  issues: Array<{ type: string; detail: string }>;
}

export interface AnomaliesDto {
  unusual_consumption: UnusualConsumptionAlert[];
  duplicate_mrn: DuplicateMrnAlert;
  grn_price_spikes: GrnPriceSpikeAlert[];
  thresholds: { consumption_factor: number; price_spike_factor: number; note: string };
}
