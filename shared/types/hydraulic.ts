export type HydraulicSection =
  | 'dashboard'
  | 'jobs'
  | 'warranty'
  | 'inventory'
  | 'procurement'
  | 'invoices'
  | 'labour-bills'
  | 'job-profit'
  | 'ledger';

export interface HydraulicAssetSearchRow {
  id: number;
  code: string;
  registration?: string | null;
  ec_code?: string | null;
  brand?: string | null;
  type?: string | null;
  status?: string | null;
  matched_alias?: string | null;
}

export interface HydraulicMachineRef {
  MachineID: number;
  CustomerID?: number | null;
  Name: string;
  Code?: string | null;
  Kind?: string | null;
  Active?: number;
  W1AssetID?: number | null;
  LinkStatus?: string | null;
}

export interface EnsureHydraulicMachineResponse {
  ok: boolean;
  machine: HydraulicMachineRef;
  created: boolean;
  asset?: HydraulicAssetSearchRow;
}
