export interface AssetRegistryFields {
  registration: string | null;
  ec_code: string | null;
  asset_class: string;
  brand: string | null;
  type: string | null;
  status: string;
  home_project_id: number | null;
  current_project_id: number | null;
  meter_type: string | null;
  current_hours: number | null;
  running_hours: number | null;
  running_km: number | null;
  in_register: number;
}

export interface AssetRegistryRecord extends AssetRegistryFields {
  id: number;
  code: string;
}

export interface AssetRegistryListItem extends AssetRegistryRecord {
  current_project: string | null;
  current_battery: string | null;
  open_jobs: number;
}

export interface AssetRegistryDetail {
  asset: AssetRegistryRecord;
  current_project: { id: number; name: string } | null;
}

export type AssetRegistryUpdate = Partial<AssetRegistryFields>;
export type AssetRegistryCreate = AssetRegistryUpdate & { code: string };

export interface AssetRegistryProject {
  id: number;
  name: string;
}

export interface AssetRegistryAliasResolution {
  assetId: number | null;
  aliasId: number | null;
  resolved: boolean;
  via: string;
}

export interface AssetRegistryAlias {
  id: number;
  raw_text: string;
  asset_id: number | null;
  resolved: number;
  source: string | null;
}

export interface AssetRegistryPhotoCreate {
  url: string;
  category: string;
  title: string | null;
  file_size: number;
}

export interface AssetRegistryPhoto {
  id: number;
  asset_id: number;
  url: string;
  category: string;
  title: string | null;
  description: string | null;
  file_size: number | null;
  created_at: string;
}

export interface AssetRegistryPhotos {
  asset_id: number;
  images: AssetRegistryPhoto[];
}

export type AssetTimelineKind = 'job' | 'issue' | 'oil' | 'fuel' | 'meter' | 'battery' | 'hydraulic';

export interface AssetTimelineEntry {
  kind: AssetTimelineKind;
  id: number | string;
  date: string | null;
  ref: string | null;
  description: string;
  cost: number | null;
  battery_id?: number;
}

export interface AssetTimeline {
  entries: AssetTimelineEntry[];
  totals: Record<'job' | 'issue' | 'oil' | 'fuel' | 'hydraulic' | 'total', number>;
}

export interface BatteryRecord {
  id: number;
  serial_no: string;
  brand: string | null;
  capacity_ah: number | null;
  warranty_date: string | null;
  current_asset_id: number | null;
  current_asset_code?: string | null;
  state: string;
}

export interface BatteryEvent {
  id: number;
  event_type: string;
  event_date: string;
  reason: string | null;
  mtn_ref: string | null;
  from_asset_code?: string | null;
  to_asset_code?: string | null;
}

export interface BatteryDetail {
  battery: BatteryRecord;
  events: BatteryEvent[];
}

export interface BatteryWarrantyRadar {
  expiring: BatteryRecord[];
  idle_in_store: BatteryRecord[];
}
