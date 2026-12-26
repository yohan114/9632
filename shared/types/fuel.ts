export type FuelType = string;

export interface FuelTransportRequest {
  id: string;
  request_no: string;
  asset_code: string;
  asset_id: number | null;
  meter_reading: number | null;
  meter_faulty: boolean;
  meter_fault_reason: string | null;
  target_tank_id: string | null;
  fuel_type: FuelType;
  approved_litres: number | null;
  requested_litres: number;
}

export interface FuelCrossCheckRow {
  request_id: string;
  request_status: string;
  request_date: string;
  asset_code: string;
  asset_display?: string;
  project_name: string;
  running_chart_no: string | null;
  issue_no: string | null;
  recommended_litres: number | null;
  requested_litres: number | null;
  actual_litres: number | null;
  total_cost_cents: number | null;
  cross_check_status: string | null;
  actual_consumption_display: string | null;
}

export interface FuelCrossCheck {
  rows: FuelCrossCheckRow[];
  summary: {
    totalRequests: number;
    fulfilledCount: number;
    flaggedCount: number;
    totalRequestedLitres: number;
    totalActualLitres: number;
  };
}
export type FuelMeterType = 'KM' | 'HOURS';
export type FuelTransferStatus = 'PENDING' | 'APPROVED' | 'IN_TRANSIT' | 'RECEIVED' | 'REJECTED' | 'CANCELLED';
export interface FuelTank {
  id: string;
  code: string;
  name: string;
  tank_type: string;
  fuel_type: FuelType;
  capacity_litres: number;
  current_litres: number | null;
  project_id: number | null;
  project_name?: string | null;
  project_code?: string | null;
  location?: string | null;
  active?: number;
  hide_stock?: boolean;
}

export interface FuelScope {
  scoped: boolean;
  scopedProjectId?: number | null;
  projectId?: number | null;
  allowedTankIds?: string[];
  tankId?: string | null;
  hideStock?: boolean;
  isPumpOnly?: boolean;
  isRequesterOnly?: boolean;
  unassigned?: boolean;
}

export interface FuelTankBootstrap {
  tanks: FuelTank[];
}

export interface FuelDip {
  id: string;
  tank_id: string;
  dip_litres: number;
  computed_balance: number;
  variance_litres: number;
  dip_date: string;
  note: string | null;
  reconciled?: number;
  reconciled_note?: string | null;
  tank_code?: string;
  tank_name?: string;
  recorder_name?: string | null;
}

export interface FuelDelivery {
  id: string;
  tank_id: string;
  litres: number;
  fuel_type: FuelType;
  supplier: string;
  invoice_number: string | null;
  cost_cents: number;
  delivery_date: string;
  status: string;
  note: string | null;
}

export interface FuelTankDetail {
  tank: FuelTank;
  dips: FuelDip[];
  deliveries: FuelDelivery[];
}

export interface FuelReconciliation { threshold_litres: number; counts: { total_tanks: number; zero_stock_count: number; low_stock_count: number; unresolved_dip_count: number; healthy_count: number }; zero_stock_tanks: FuelTank[]; unresolved_dips: FuelDip[]; recent_dips: FuelDip[] }
export interface FuelIssue {
  id: string;
  issue_no: string;
  asset_id: number | null;
  asset_code: string;
  asset_display?: string;
  vehicle_ref?: string | null;
  fuel_type: FuelType;
  litres: number;
  fuel_price_cents: number;
  unit_price: number;
  total_cost_cents: number;
  issue_date: string;
  meter_reading: number | null;
  meter_type: FuelMeterType;
  meter_faulty: number | boolean;
  meter_fault_reason: string | null;
  source_tank_id: string | null;
  tank_name?: string | null;
  project_id: number | null;
  target_project_id?: number | null;
  project_name?: string | null;
  driver_name: string | null;
  pump_location: string | null;
  fuel_request_id: string | null;
  cross_check_status: string | null;
  is_voided: number | boolean;
  voided?: number | boolean;
  source_type?: string | null;
  asset_master_code?: string | null;
  asset_ec_code?: string | null;
  asset_registration?: string | null;
}

export interface FuelIssueList {
  rows: FuelIssue[];
  total: number;
  limit: number;
  offset: number;
}

export interface FuelIssueCreate {
  assetCode: string;
  litres: number;
  fuelType: FuelType;
  meterReading?: number | null;
  meterType?: FuelMeterType;
  meterFaulty?: boolean;
  meterFaultReason?: string;
  issueDate?: string;
  sourceTankId?: string;
  sourceProjectId?: number;
  targetProjectId?: number;
  driverName?: string;
  stationName?: string;
  pumpLocation?: string;
  fuelPriceCents?: number;
  pricePerLitre?: number;
  fuelRequestId?: string;
  runningChartNo?: string;
  tripPurpose?: string;
  notes?: string;
  isDirectBilled?: boolean;
  signatureUrl?: string;
}

export interface FuelIssueCorrection {
  id: string;
  fuel_issue_id: string;
  correction_type: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  requested_by: number;
  requester_name?: string;
  approved_by?: number | null;
  approver_name?: string | null;
  requested_at: string;
  issue_no?: string;
  reason: string;
  before_litres: number | null;
  after_litres: number | null;
  before_meter: number | null;
  after_meter: number | null;
  review_note?: string | null;
  before_data?: string;
  after_data?: string;
}

export interface FuelCorrectionCreate {
  fuelIssueId: string;
  correctionType: 'EDIT' | 'VOID';
  reason: string;
  newLitres?: number;
  newMeter?: number;
  newIssueDate?: string;
  newFuelKind?: FuelType;
  newPricePerLitre?: number;
  autoApprove?: boolean;
}

export interface FuelStats { today: { issues_count: number; total_litres: number; total_cost_cents: number }; month: { issues_count: number; total_litres: number; total_cost_cents: number }; tanks: { total_tanks: number; total_stock_litres: number | null; total_capacity_litres: number; hide_stock?: boolean }; currentDieselCents: number; currentDieselEffectiveDate: string | null; activePrices: Record<string, { pricePerLitreCents: number; effectiveDate: string | null; source: string }>; pendingCorrections: number; pendingRequests: number }
export interface FuelTankTransfer {
  id: string;
  transfer_no: string;
  source_tank_id: string;
  dest_tank_id: string;
  source_tank_code?: string;
  source_tank_name?: string;
  dest_tank_code?: string;
  dest_tank_name?: string;
  source_tank_current_litres?: number | null;
  dest_tank_current_litres?: number | null;
  requested_litres: number;
  approved_litres: number | null;
  dispatched_litres: number | null;
  received_litres: number | null;
  variance_litres: number | null;
  fuel_type: FuelType;
  status: FuelTransferStatus;
  requested_channel: string;
  requested_at: string;
  requested_by: number;
  requested_date?: string | null;
  bowser_asset_id: number | null;
  bowser_code: string | null;
  bowser_display?: string | null;
  driver_name: string | null;
  seal_no: string | null;
  reason: string | null;
  review_note?: string | null;
  rejection_reason?: string | null;
  dispatched_at?: string | null;
  received_at?: string | null;
  hide_stock?: boolean;
}

export interface FuelTankTransferSummary {
  pending: number;
  approved: number;
  inTransit: number;
  received: number;
  openTotal: number;
}

export interface FuelTankTransferBootstrap { sourceTanks: FuelTank[]; destTanks: FuelTank[]; bowsers: Array<{ id: number; code: string; ec_code: string | null; registration: string | null; category: string | null; type: string | null; current_project_id: number | null; current_site: string; display: string }>; fuelScope: FuelScope }
export interface FuelTankTransferList {
  transfers: FuelTankTransfer[];
  summary: FuelTankTransferSummary;
  fuelScope: FuelScope;
}

export interface FuelTankTransferCreate {
  sourceTankId: string;
  destTankId: string;
  requestedLitres: number;
  fuelType?: FuelType;
  bowserAssetId?: number;
  bowserCode?: string;
  driverName?: string;
  reason?: string;
  requestedDate?: string;
  requireApproval?: boolean;
}

export interface FuelMeterCheck { found: boolean; ok: boolean; asset: { id: number; code: string; ec_code: string | null; registration: string | null; display: string; category: string | null; meter_type: FuelMeterType } | null; previous: { value: number; reading_date: string; source: string } | null; delta?: number | null; warning?: string | null; band?: { econ: number | null; typ: number | null; heavy: number | null; unit: string } | null; consumptionBand?: FuelMeterCheck['band'] }

export type WorkingFleetOperationStatus =
  | 'WORK-VERIFIED-SAME-DAY'
  | 'WORK-VERIFIED-INTERVAL'
  | 'FUEL-ISSUED-ONLY'
  | 'CONDITION-CONFLICT';

export type WorkingFleetOwnership = 'OWNED' | 'HIRED' | 'THIRD_PARTY' | 'UNKNOWN';

export interface WorkingFleetRunMeta {
  runId: string;
  reportName: string;
  reportVersion: string;
  generatedAt: string;
  generatedAtSlst: string;
  fromDate: string;
  toDate: string;
  sourceCutoff: string | null;
  filters: {
    projectId: number | string | null;
    subSiteId: number | null;
    category: string | null;
    ownership: string | null;
    fuelType: string | null;
    assetSearch: string | null;
    operationStatus: string | null;
  };
  scope: {
    scoped: boolean;
    projectId: number | null;
    allowedTankIds: string[] | null;
    unassigned: boolean;
  };
  costVisible: boolean;
  totals: {
    qualifyingIssues: number;
    uniqueAssets: number;
    totalAssetDays: number;
    totalSiteAssetDays: number;
    activeSites: number;
    totalLitres: number;
    totalCostLkr: number | null;
    exceptionsCount: number;
  };
}

export interface WorkingFleetDailyRow {
  key: string;
  date: string;
  operatingProjectId: number | null;
  operatingProjectCode: string | null;
  operatingProjectName: string;
  operatingSiteId: number | null;
  operatingSiteName: string;
  operatingSiteSource: string;
  operatingSiteSourceLabel: string;
  siteConfidence: 'HIGH' | 'MEDIUM' | 'UNRESOLVED';
  siteUnresolved: boolean;
  assetId: number;
  assetCode: string;
  ecCode: string | null;
  registration: string | null;
  assetDisplay: string;
  category: string;
  classificationGroup: string;
  broadBucket: 'VEHICLE' | 'MACHINERY' | 'UNCLASSIFIED';
  makeModel: string | null;
  ownership: WorkingFleetOwnership;
  ownershipLabel: string;
  lifecycleStatus: string;
  fuelType: string;
  issueCount: number;
  totalLitres: number;
  totalCostCents: number;
  totalCostLkr: number | null;
  meterReading: number | null;
  meterType: FuelMeterType;
  meterFaulty: boolean;
  driverName: string | null;
  issueNos: string[];
  issueIds: string[];
  fuelSource: string;
  fuelSourceProject: string | null;
  multiSiteDay: boolean;
  sourceDiffersFromOperating: boolean;
  operationStatus: WorkingFleetOperationStatus;
  operationStatusLabel: string;
  fuelConfirmed: true;
}

export interface WorkingFleetAssetRow {
  assetId: number;
  assetCode: string;
  ecCode: string | null;
  registration: string | null;
  assetDisplay: string;
  category: string;
  classificationGroup: string;
  classificationLabel: string;
  broadBucket: 'VEHICLE' | 'MACHINERY' | 'UNCLASSIFIED';
  isVehicle: boolean;
  isMachinery: boolean;
  isUnclassified: boolean;
  makeModel: string | null;
  ownership: WorkingFleetOwnership;
  ownershipLabel: string;
  lifecycleStatus: string;
  firstFuelDate: string;
  lastFuelDate: string;
  activeDays: number;
  sitesVisited: number;
  historicalSites: string[];
  hasUnresolvedSite: boolean;
  issueCount: number;
  totalLitres: number;
  totalCostCents: number;
  totalCostLkr: number | null;
  avgLitresPerDay: number;
  latestMeter: number | null;
  latestMeterDate: string | null;
  meterType: FuelMeterType;
  meterIntervalDelta: number | null;
  latestDriver: string | null;
  operationStatus: WorkingFleetOperationStatus;
  operationStatusLabel: string;
  sameDayVerifiedDays: number;
  intervalVerifiedDays: number;
  fuelOnlyDays: number;
  conflictDays: number;
  fuelConfirmed: true;
}

export interface WorkingFleetSiteRow {
  projectKey: string;
  projectId: number | null;
  projectCode: string;
  projectName: string;
  unresolved: boolean;
  distinctVehicles: number;
  distinctMachinery: number;
  distinctUnclassified: number;
  totalUniqueAssets: number;
  distinctActiveDays: number;
  issueCount: number;
  totalLitres: number;
  totalCostCents: number;
  totalCostLkr: number | null;
  firstFuelDate: string;
  lastFuelDate: string;
  assets: Array<{
    assetId: number;
    assetCode: string;
    ecCode: string | null;
    registration: string | null;
    assetDisplay: string;
    category: string;
    broadBucket: 'VEHICLE' | 'MACHINERY' | 'UNCLASSIFIED';
    ownershipLabel: string;
    firstFuelDate: string;
    lastFuelDate: string;
    activeDays: number;
    issueCount: number;
    totalLitres: number;
    totalCostCents: number;
    totalCostLkr: number | null;
  }>;
}

export interface WorkingFleetExceptionRow {
  id: string;
  type: string;
  severity: 'HIGH' | 'WARNING' | 'INFO';
  excludedFromMain: boolean;
  issueId: string | null;
  issueNo: string | null;
  localDate: string | null;
  assetId: number | null;
  assetCode: string | null;
  assetDisplay: string;
  operatingProjectId: number | null;
  operatingProjectName: string;
  dispensingProjectName: string;
  litres: number | null;
  totalCostLkr: number | null;
  reason: string;
  reviewStatus: string;
}

export interface WorkingFleetPagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasPrev: boolean;
  hasNext: boolean;
}
