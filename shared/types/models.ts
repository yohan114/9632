export type MoneyValue = number | string | null | undefined;

export interface StoreDto {
  id: number;
  name: string;
  code?: string | null;
  store_type?: string | null;
}

export interface JobDto {
  id: number;
  status: string;
  type?: string;
  asset_id?: number | null;
}

export interface FuelTransferDto {
  id: number;
  status: string;
  requested_date?: string | null;
  litres?: number;
}

export interface HydraulicJobDto {
  id: number;
  status: string;
  customer_id?: number;
}
