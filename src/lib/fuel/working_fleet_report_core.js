'use strict';

/**
 * Fuel-Confirmed Working Vehicles & Machinery Report — Shared Calculation Core
 *
 * Pure JS (zero DB dependency) so SQLite (`src/lib/fuel/working_fleet_report.js`)
 * and PostgreSQL 16 (`src/db/repos/workingFleetFuelReportPostgres.js`) produce
 * identical, reconciled results.
 *
 * Core separation invariant:
 *   1. Fuel issue records decide inclusion (valid, non-voided, litres > 0, non-transfer, canonical asset).
 *   2. Dated deployment history decides historical operating site (never asset.current_project_id).
 *   3. Tank / station metadata decides fuel dispensing source location.
 *   4. Operational records (running charts, daily conditions, breakdowns, meter deltas)
 *      decide whether actual work was independently verified.
 */

const crypto = require('node:crypto');
const { resolveVehicleIdentity, squashCode } = require('../vehicle_label');

const REPORT_VERSION = '1.0.0';

// Reuses the validated site_summary.js / fuel_timeline.js non-machine exclusion patterns verbatim.
const NON_MACHINE_CODE_RE = /^(TRANSFER|CORRECTION|LABORATORY|LAB|PUMP[-_ ]?ADJ|STOCK[-_ ]?ADJ)[-_ ]|^SITE[-_]|^(OTH-CEP03E|DATABASE CHANGING ERROR|ERROR CORRECTION|FIRE DRILL|GENERAL\s*\/\s*CLEANING)$/i;
const NON_MACHINE_TEXT_RE = /\b(not a machine|transferred out|pump correction|stock adjustment|laboratory work)\b/i;
const HIRED_TEXT_RE = /\(hired\)|ownership:\s*hired|\b(billed[_ ]?direct|settled direct|billed[_ ]?outside|paid outside)\b/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_METER_PER_DAY = { KM: 1500, HOURS: 24 };

const VALID_EXPLICIT_PROJECT_SOURCES = new Set([
  'explicit',
  'explicit_target',
  'manual',
  'fuel_request',
  'parent_jc',
  'parent_jr',
  'assignment_history',
  'asset_moves',
  'site_store',
]);

const CLASSIFICATION_GROUPS = Object.freeze([
  { key: 'ROAD_VEHICLES', label: 'Road Vehicles' },
  { key: 'HEAVY_EARTHMOVING', label: 'Heavy Earthmoving / Construction Machinery' },
  { key: 'LIFTING_CONCRETE', label: 'Lifting / Concrete Equipment' },
  { key: 'GENERATORS_POWERED', label: 'Generators, Compressors & Powered Equipment' },
  { key: 'OTHER_ELIGIBLE', label: 'Other Eligible Fuel-Consuming Assets' },
  { key: 'UNCLASSIFIED', label: 'Unclassified (Incomplete Asset Master)' },
]);

const OWNERSHIP_LABELS = Object.freeze({
  OWNED: 'Company-owned',
  HIRED: 'Hired/leased',
  THIRD_PARTY: 'Third-party/other',
  UNKNOWN: 'Ownership unknown',
});

const STATUS_LABELS = Object.freeze({
  'WORK-VERIFIED-SAME-DAY': 'Work Verified (Same-Day)',
  'WORK-VERIFIED-INTERVAL': 'Work Verified (Interval)',
  'FUEL-ISSUED-ONLY': 'Fuel Issued Only',
  'CONDITION-CONFLICT': 'Condition Conflict',
  'SITE-UNRESOLVED': 'Site Unresolved',
  'ASSET-UNMATCHED': 'Asset Unmatched',
});

const ATTRIBUTION_LABELS = Object.freeze({
  explicit_target: 'Explicit issue destination',
  issue_project: 'Operational issue project',
  assignment_history: 'Dated assignment',
  asset_moves: 'Dated movement',
  validated_allocation: 'Validated allocation',
  unresolved: 'Unresolved',
});

const r1 = (v) => Math.round((Number(v) || 0) * 10) / 10;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const r3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;

function isTruthyFlag(v) {
  return v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
}

function posIntOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalize an ISO date, SQLite UTC datetime string, or Date object into
 * a Sri Lanka Standard Time (UTC+05:30, no DST) YYYY-MM-DD calendar date.
 */
function slstDate10(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms)) return null;
    return new Date(ms + 330 * 60000).toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (DATE_RE.test(s)) return s;

  let ms = NaN;
  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T'));
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const iso = s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`;
    ms = Date.parse(iso);
  }
  if (Number.isFinite(ms)) {
    return new Date(ms + 330 * 60000).toISOString().slice(0, 10);
  }
  const prefix = s.slice(0, 10);
  return DATE_RE.test(prefix) ? prefix : null;
}

/**
 * Parse a timestamp into UTC epoch milliseconds for strict chronological ordering.
 */
function parseTimestampMs(raw) {
  if (!raw) return 0;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const s = String(raw).trim();
  if (!s) return 0;
  if (DATE_RE.test(s)) return Date.parse(`${s}T00:00:00+05:30`) || 0;
  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    return Date.parse(s.includes('T') ? s : s.replace(' ', 'T')) || 0;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    const iso = s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`;
    return Date.parse(iso) || 0;
  }
  return Date.parse(s) || 0;
}

function todaySlst(now = new Date()) {
  return slstDate10(now);
}

function addIsoDays(isoDate, deltaDays) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function isValidIsoDate(s) {
  if (!s || !DATE_RE.test(String(s).trim())) return false;
  const clean = String(s).trim();
  const [y, m, d] = clean.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function resolveDefaultDateRange(now = new Date()) {
  const today = todaySlst(now);
  return {
    fromDate: `${today.slice(0, 4)}-01-01`,
    toDate: today,
  };
}

function isNonMachineFuelRow(issue, asset) {
  const code = String((asset && (asset.code || asset.ec_code)) || (issue && (issue.asset_code || issue.vehicle_ref)) || '').trim();
  const typeLower = String((asset && asset.type) || '').trim().toLowerCase();
  const text = `${(asset && asset.type) || ''} ${(asset && asset.notes) || ''} ${(issue && issue.notes) || ''}`;
  if (NON_MACHINE_CODE_RE.test(code)) return { nonMachine: true, reason: 'NON_MACHINE_CODE' };
  if (typeLower === 'project site' || typeLower === 'site') return { nonMachine: true, reason: 'PROJECT_SITE_SENTINEL' };
  if (NON_MACHINE_TEXT_RE.test(text)) return { nonMachine: true, reason: 'NON_MACHINE_TEXT' };
  if (issue && Number(issue.litres) < 0) return { nonMachine: true, reason: 'NEGATIVE_LITRES' };
  return { nonMachine: false, reason: null };
}

function isNonMachineAssetRecord(asset) {
  if (!asset) return true;
  const res = isNonMachineFuelRow(null, asset);
  return res.nonMachine;
}

function resolveOwnership(asset) {
  if (!asset) return 'UNKNOWN';
  const raw = String(asset.ownership || '').trim().toUpperCase();
  if (raw === 'OWNED' || raw === 'COMPANY' || raw === 'COMPANY_OWNED' || raw === 'COMPANY-OWNED') return 'OWNED';
  if (raw === 'HIRED' || raw === 'LEASED' || raw === 'RENTED') return 'HIRED';
  if (raw === 'THIRD_PARTY' || raw === 'THIRD-PARTY' || raw === 'EXTERNAL' || raw === 'SUBCONTRACTOR' || raw === 'OTHER') return 'THIRD_PARTY';
  const text = `${asset.type || ''} ${asset.notes || ''} ${asset.category || ''}`;
  if (HIRED_TEXT_RE.test(text)) return 'HIRED';
  if (/\b(subcontractor|third[- ]party)\b/i.test(text)) return 'THIRD_PARTY';
  if (/\bownership:\s*owned\b/i.test(text)) return 'OWNED';
  return 'UNKNOWN';
}

const PLACEHOLDER_TYPE_RE = /^(other asset|from site fuel sheet|from the |site equipment|confirm type|set type|unknown|null|n\/a|pending|tbd|quick added|project site|site$)/i;

function classifyAsset(asset, rateCard = null) {
  if (!asset) {
    return {
      groupKey: 'UNCLASSIFIED',
      groupLabel: 'Unclassified (Incomplete Asset Master)',
      broadBucket: 'UNCLASSIFIED', // VEHICLE | MACHINERY | UNCLASSIFIED
      categoryDisplay: 'Unclassified',
      isVehicle: false,
      isMachinery: false,
      isUnclassified: true,
    };
  }

  const rawCat = String(asset.category || '').trim();
  const rawType = String(asset.type || '').trim();
  const rawRateCat = String((rateCard && rateCard.category_name) || '').trim();
  const rawEquip = String((rateCard && rateCard.equip_type) || '').trim().toUpperCase();
  const rawClass = String(asset.asset_class || '').trim().toLowerCase();

  const usableText = [rawCat, rawType, rawRateCat]
    .filter((t) => t && !PLACEHOLDER_TYPE_RE.test(t) && !NON_MACHINE_TEXT_RE.test(t))
    .join(' | ');

  const categoryDisplay = rawCat || (!PLACEHOLDER_TYPE_RE.test(rawType) ? rawType : '') || rawRateCat || 'Unclassified';

  if (!usableText) {
    // Do NOT guess from vehicle code alone; only use explicit asset_class === 'generator' if non-empty.
    if (rawClass === 'generator') {
      return {
        groupKey: 'GENERATORS_POWERED',
        groupLabel: 'Generators, Compressors & Powered Equipment',
        broadBucket: 'MACHINERY',
        categoryDisplay: 'Generator',
        isVehicle: false,
        isMachinery: true,
        isUnclassified: false,
      };
    }
    return {
      groupKey: 'UNCLASSIFIED',
      groupLabel: 'Unclassified (Incomplete Asset Master)',
      broadBucket: 'UNCLASSIFIED',
      categoryDisplay: rawType || 'Unclassified',
      isVehicle: false,
      isMachinery: false,
      isUnclassified: true,
    };
  }

  const s = usableText.toUpperCase();

  // 1. Lifting / Concrete Equipment (check before "Truck" so Truck Mixer / Pump Truck / Boom Truck stay accurate)
  if (/\b(CRANE|FORK\s*LIFT|FOCK\s*LIFT|TRUCK\s*MIXER|SELF\s*LOADER|CONCRETE\s*MIXER|PUMP\s*TRUCK|CONCRETE\s*PUMP|BATCHING|TELEHANDLER|MAN\s*LIFT|HOIST|BOOM\s*TRUCK|BOOM\s*LIFT|HIAB|MIXER)\b/.test(s)) {
    return {
      groupKey: 'LIFTING_CONCRETE',
      groupLabel: 'Lifting / Concrete Equipment',
      broadBucket: 'MACHINERY',
      categoryDisplay,
      isVehicle: false,
      isMachinery: true,
      isUnclassified: false,
    };
  }

  // 2. Generators, Compressors & Powered Equipment
  if (/\b(GENERATOR|WELDING\s*GENE|COMPRESSOR|WATER\s*PUMP|DEWATERING|LIGHT\s*TOWER|POKER|PLATE\s*COMPACTOR|CONCRETE\s*CUTTER|ASPHALT\s*CUTTER|VIBRATOR|POWER\s*TROWEL|RAMMER|PORTABLE|PRESSURE\s*WASHER|CHAIN\s*SAW|BRUSH\s*CUTTER|GRASS\s*CUTTER|BLOWER|SPRAYER)\b/.test(s) || rawClass === 'generator') {
    return {
      groupKey: 'GENERATORS_POWERED',
      groupLabel: 'Generators, Compressors & Powered Equipment',
      broadBucket: 'MACHINERY',
      categoryDisplay,
      isVehicle: false,
      isMachinery: true,
      isUnclassified: false,
    };
  }

  // 3. Heavy Earthmoving / Construction Machinery
  if (/\b(EXCAVATOR|BACKHOE|JCB|SKID\s*STEER|ROLLER|GRADER|WHEEL\s*LOADER|LOADER|BULLDOZER|DOZER|PAVER|COMPACTOR|TRENCHER|CRUSHER|COLD\s*PLANER|MILLING|PILING|RIG|DRILL|DUMPER|ROAD\s*ROLLER|STABILIZER|TAR\s*BOILER|CHIP\s*SPREADER|SWEEPER|PLANT\s*EQUIPMENT)\b/.test(s)) {
    return {
      groupKey: 'HEAVY_EARTHMOVING',
      groupLabel: 'Heavy Earthmoving / Construction Machinery',
      broadBucket: 'MACHINERY',
      categoryDisplay,
      isVehicle: false,
      isMachinery: true,
      isUnclassified: false,
    };
  }

  // 4. Road Vehicles
  if (/\b(DUMP\s*TRUCK|TIPPER|DOUBLE\s*CAB|SINGLE\s*CAB|CREW\s*CAB|CAB|MOTOR\s*BICYCLE|MOTOR\s*BIKE|BIKE|SCOOTER|VAN|BUS|CAR|JEEP|SUV|LORRY|PRIME\s*MOVER|TRAILER|WATER\s*BOWSER|DIESEL\s*BOWSER|FUEL\s*BOWSER|BITUMEN\s*BOWSER|BOWSER|PICK\s*-?\s*UP|FLAT\s*BED|LOW\s*BED|BED|TRUCK|VEHICLE|MULTI\s*PURPOSE|THREE\s*WHEEL|TUK)\b/.test(s)) {
    return {
      groupKey: 'ROAD_VEHICLES',
      groupLabel: 'Road Vehicles',
      broadBucket: 'VEHICLE',
      categoryDisplay,
      isVehicle: true,
      isMachinery: false,
      isUnclassified: false,
    };
  }

  // 5. Other explicit eligible equipment (e.g., Farm Tractor, Tractor, Boat, etc.)
  if (/\b(TRACTOR|BOAT|BARGE|WASHING\s*PLANT|SCREENER|CRUSHING|EQUIPMENT|MACHINE)\b/.test(s) || rawEquip === 'PORTABLE' || rawEquip === 'HEAVY') {
    return {
      groupKey: 'OTHER_ELIGIBLE',
      groupLabel: 'Other Eligible Fuel-Consuming Assets',
      broadBucket: rawClass === 'vehicle' ? 'VEHICLE' : 'MACHINERY',
      categoryDisplay,
      isVehicle: rawClass === 'vehicle',
      isMachinery: rawClass !== 'vehicle',
      isUnclassified: false,
    };
  }

  return {
    groupKey: 'UNCLASSIFIED',
    groupLabel: 'Unclassified (Incomplete Asset Master)',
    broadBucket: 'UNCLASSIFIED',
    categoryDisplay,
    isVehicle: false,
    isMachinery: false,
    isUnclassified: true,
  };
}

function buildAssetIndexes(assets = [], aliases = [], identityMappings = []) {
  const byId = new Map();
  const byExact = new Map(); // UPPER trimmed -> Set<assetId>
  const bySquash = new Map(); // squashed -> Set<assetId>

  const addToMulti = (map, key, id) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(id);
  };

  for (const a of assets) {
    const id = posIntOrNull(a.id);
    if (!id) continue;
    byId.set(id, a);
    for (const raw of [a.ec_code, a.code, a.registration]) {
      const k = String(raw || '').trim().toUpperCase();
      if (k) addToMulti(byExact, k, id);
      const sq = squashCode(raw);
      if (sq && sq.length >= 2) addToMulti(bySquash, sq, id);
    }
  }

  const aliasToAssets = new Map();
  for (const al of aliases || []) {
    const aid = posIntOrNull(al.asset_id);
    if (!aid || !byId.has(aid)) continue;
    const raw = String(al.alias || al.alias_norm || '').trim().toUpperCase();
    if (raw) addToMulti(aliasToAssets, raw, aid);
    const sq = squashCode(al.alias || al.alias_norm);
    if (sq && sq.length >= 2) addToMulti(aliasToAssets, `SQ:${sq}`, aid);
  }

  const mappingToAssets = new Map();
  for (const m of identityMappings || []) {
    if (m.entity_type && String(m.entity_type).toUpperCase() !== 'ASSET') continue;
    const aid = posIntOrNull(m.target_id);
    if (!aid || !byId.has(aid)) continue;
    for (const raw of [m.source_id, m.source_code]) {
      const k = String(raw || '').trim().toUpperCase();
      if (k) addToMulti(mappingToAssets, k, aid);
    }
  }

  return { byId, byExact, bySquash, aliasToAssets, mappingToAssets };
}

function resolveCanonicalAsset(issue, idx) {
  const rawAssetId = posIntOrNull(issue.asset_id);
  const issueCode = String(issue.asset_code || '').trim();
  const issueRef = String(issue.vehicle_ref || '').trim();
  const candidates = [issueCode, issueRef].filter(Boolean);

  if (rawAssetId && idx.byId.has(rawAssetId)) {
    const asset = idx.byId.get(rawAssetId);
    // Detect code/registration mismatch if issue carries a non-empty code different from all canonical keys
    let codeMismatch = false;
    const assetKeys = new Set(
      [asset.code, asset.ec_code, asset.registration]
        .map((x) => squashCode(x))
        .filter(Boolean)
    );
    if (issueCode && assetKeys.size > 0 && !assetKeys.has(squashCode(issueCode))) {
      // Allow alias match without flagging false mismatch
      const aliasSet = idx.aliasToAssets.get(issueCode.toUpperCase()) || idx.aliasToAssets.get(`SQ:${squashCode(issueCode)}`);
      if (!aliasSet || !aliasSet.has(rawAssetId)) {
        codeMismatch = true;
      }
    }
    return { asset, assetId: rawAssetId, matchMethod: 'ASSET_ID', ambiguous: false, codeMismatch };
  }

  // Try identity mapping, then exact code/reg, then alias, then squashed exact (ONLY if unambiguous = 1 match).
  for (const cand of candidates) {
    const up = cand.toUpperCase();
    const mapHits = idx.mappingToAssets.get(up);
    if (mapHits && mapHits.size === 1) {
      const aid = [...mapHits][0];
      return { asset: idx.byId.get(aid), assetId: aid, matchMethod: 'IDENTITY_MAP', ambiguous: false, codeMismatch: false };
    }
    const exactHits = idx.byExact.get(up);
    if (exactHits && exactHits.size === 1) {
      const aid = [...exactHits][0];
      return { asset: idx.byId.get(aid), assetId: aid, matchMethod: 'EXACT_CODE_OR_REG', ambiguous: false, codeMismatch: false };
    }
    if (exactHits && exactHits.size > 1) {
      return { asset: null, assetId: null, matchMethod: 'AMBIGUOUS_EXACT', ambiguous: true, codeMismatch: false };
    }
  }

  for (const cand of candidates) {
    const up = cand.toUpperCase();
    const sq = squashCode(cand);
    const aliasHits = idx.aliasToAssets.get(up) || (sq ? idx.aliasToAssets.get(`SQ:${sq}`) : null);
    if (aliasHits && aliasHits.size === 1) {
      const aid = [...aliasHits][0];
      return { asset: idx.byId.get(aid), assetId: aid, matchMethod: 'ASSET_ALIAS', ambiguous: false, codeMismatch: false };
    }
    if (aliasHits && aliasHits.size > 1) {
      return { asset: null, assetId: null, matchMethod: 'AMBIGUOUS_ALIAS', ambiguous: true, codeMismatch: false };
    }
    if (sq && sq.length >= 2) {
      const sqHits = idx.bySquash.get(sq);
      if (sqHits && sqHits.size === 1) {
        const aid = [...sqHits][0];
        return { asset: idx.byId.get(aid), assetId: aid, matchMethod: 'NORMALIZED_CODE', ambiguous: false, codeMismatch: false };
      }
      if (sqHits && sqHits.size > 1) {
        return { asset: null, assetId: null, matchMethod: 'AMBIGUOUS_NORMALIZED', ambiguous: true, codeMismatch: false };
      }
    }
  }

  return { asset: null, assetId: null, matchMethod: rawAssetId ? 'DANGLING_ASSET_ID' : 'UNMATCHED', ambiguous: false, codeMismatch: false };
}

function indexByAsset(rows = []) {
  const map = new Map();
  for (const r of rows || []) {
    const aid = posIntOrNull(r.asset_id);
    if (!aid) continue;
    if (!map.has(aid)) map.set(aid, []);
    map.get(aid).push(r);
  }
  return map;
}

function resolveOperatingSiteAtDate({
  issue,
  assetId,
  localDate,
  tankProjectId,
  assignmentsByAsset,
  movesByAsset,
  allocationsByAsset,
  projectsById,
  sitesById,
}) {
  const mk = (projectId, siteId, source, confidence) => {
    const p = projectId ? projectsById.get(projectId) : null;
    const s = siteId ? sitesById.get(siteId) : null;
    return {
      operatingProjectId: p ? projectId : (projectId || null),
      operatingProjectCode: p ? (p.code || `P-${projectId}`) : (projectId ? `P-${projectId}` : null),
      operatingProjectName: p ? p.name : (projectId ? `Project #${projectId}` : 'Unresolved Operating Site'),
      operatingSiteId: s ? siteId : null,
      operatingSiteName: s ? s.name : null,
      operatingSiteSource: source,
      operatingSiteSourceLabel: ATTRIBUTION_LABELS[source] || source,
      siteConfidence: confidence,
      unresolved: !projectId,
    };
  };

  // 1. Explicit target_project_id on fuel issue
  const targetPid = posIntOrNull(issue.target_project_id);
  if (targetPid) {
    return mk(targetPid, null, 'explicit_target', 'HIGH');
  }

  // 2. Operational project_id when NOT merely copied from tank_site / fallback_asset_current / unassigned
  const issuePid = posIntOrNull(issue.project_id);
  const pidSrc = String(issue.project_id_source || '').trim().toLowerCase();
  if (
    issuePid
    && pidSrc !== 'tank_site'
    && pidSrc !== 'unassigned'
    && pidSrc !== 'fallback_asset_current'
    && (VALID_EXPLICIT_PROJECT_SOURCES.has(pidSrc) || tankProjectId == null || issuePid !== tankProjectId)
  ) {
    return mk(issuePid, null, 'issue_project', VALID_EXPLICIT_PROJECT_SOURCES.has(pidSrc) ? 'HIGH' : 'MEDIUM');
  }

  // 3. Dated fleet_asset_assignments covering localDate
  if (assetId && localDate) {
    const list = assignmentsByAsset.get(assetId) || [];
    const matches = [];
    for (const fa of list) {
      const pid = posIntOrNull(fa.project_id);
      if (!pid) continue;
      const start = slstDate10(fa.start_date);
      const end = fa.end_date ? slstDate10(fa.end_date) : null;
      if (start && start <= localDate && (!end || end >= localDate)) {
        matches.push({ fa, pid, start, end });
      }
    }
    if (matches.length) {
      matches.sort((a, b) => {
        const aManual = String(a.fa.origin || '').toUpperCase() !== 'FUEL' ? 0 : 1;
        const bManual = String(b.fa.origin || '').toUpperCase() !== 'FUEL' ? 0 : 1;
        if (aManual !== bManual) return aManual - bManual;
        const aOpen = a.end == null ? 0 : 1;
        const bOpen = b.end == null ? 0 : 1;
        if (aOpen !== bOpen) return aOpen - bOpen;
        if (a.start !== b.start) return b.start.localeCompare(a.start);
        return String(b.fa.id || '').localeCompare(String(a.fa.id || ''));
      });
      const best = matches[0];
      const conf = String(best.fa.origin || '').toUpperCase() === 'FUEL' ? 'MEDIUM' : 'HIGH';
      return mk(best.pid, null, 'assignment_history', conf);
    }

    // 4. Dated asset_moves replay covering localDate
    const moves = movesByAsset.get(assetId) || [];
    if (moves.length) {
      const sorted = [...moves].sort((a, b) => {
        const da = slstDate10(a.move_date) || '';
        const db = slstDate10(b.move_date) || '';
        if (da !== db) return da.localeCompare(db);
        return (Number(a.id) || 0) - (Number(b.id) || 0);
      });
      let atPid = posIntOrNull(sorted[0].from_project_id);
      let atSid = posIntOrNull(sorted[0].from_site_id);
      let applied = false;
      for (const m of sorted) {
        const md = slstDate10(m.move_date);
        if (md && md <= localDate) {
          atPid = posIntOrNull(m.to_project_id);
          atSid = posIntOrNull(m.to_site_id);
          applied = true;
        } else {
          break;
        }
      }
      if (applied && atPid) {
        return mk(atPid, atSid, 'asset_moves', 'MEDIUM');
      }
    }

    // 5. Validated fleet_vehicle_allocations for that period
    const ym = localDate.slice(0, 7);
    const allocs = (allocationsByAsset.get(assetId) || []).filter((va) => {
      if (va.active !== undefined && va.active !== null && !isTruthyFlag(va.active)) return false;
      if (!posIntOrNull(va.project_id)) return false;
      const df = va.date_from ? slstDate10(va.date_from) : null;
      const dt = va.date_to ? slstDate10(va.date_to) : null;
      if (df) {
        if (df > localDate) return false;
        if (dt && dt < localDate) return false;
        return true;
      }
      const mf = va.month_from ? String(va.month_from).slice(0, 7) : null;
      const mt = va.month_to ? String(va.month_to).slice(0, 7) : null;
      if (mf) {
        if (mf > ym) return false;
        if (mt && mt < ym) return false;
        return true;
      }
      return String(va.month || '').slice(0, 7) === ym;
    });
    if (allocs.length) {
      allocs.sort((a, b) => {
        const aMan = String(a.origin || '').toUpperCase() === 'MANUAL' || isTruthyFlag(a.locked) ? 0 : 1;
        const bMan = String(b.origin || '').toUpperCase() === 'MANUAL' || isTruthyFlag(b.locked) ? 0 : 1;
        if (aMan !== bMan) return aMan - bMan;
        return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
      });
      const best = allocs[0];
      return mk(posIntOrNull(best.project_id), null, 'validated_allocation', 'MEDIUM');
    }
  }

  // 6. Unresolved — NEVER fall back to assets.current_project_id or tank.project_id as historical operating site.
  return mk(null, null, 'unresolved', 'UNRESOLVED');
}

function computeIssueCostCents(fi) {
  const litres = Number(fi.litres) || 0;
  const unitCents = Number(fi.fuel_price_cents || fi.price_per_litre_cents || 0)
    || Math.round((Number(fi.unit_price) || 0) * 100);
  const rawTotal = fi.total_cost_cents != null && Number(fi.total_cost_cents) > 0
    ? Number(fi.total_cost_cents)
    : (fi.cost_cents != null && Number(fi.cost_cents) > 0
      ? Number(fi.cost_cents)
      : (fi.total_price != null && Number(fi.total_price) > 0
        ? Math.round(Number(fi.total_price) * 100)
        : Math.round(litres * unitCents)));
  return {
    unitPriceCents: Math.round(unitCents),
    totalCostCents: Math.round(rawTotal),
  };
}

/**
 * Compute coherent positive intervals from chronologically ordered meter readings
 * (same meter type, non-negative step, step <= physical per-day cap).
 * Returns { hasInterval, totalDelta, intervals: [{ startDate, endDate, startVal, endVal, delta, meterType }], meterType }
 */
function computeMeterIntervals(readings = []) {
  const byType = new Map();
  for (const r of readings) {
    const val = numOrNull(r.reading);
    const d10 = slstDate10(r.date);
    if (val === null || val <= 0 || !d10) continue;
    const mt = String(r.meterType || 'HOURS').toUpperCase() === 'KM' ? 'KM' : 'HOURS';
    if (!byType.has(mt)) byType.set(mt, []);
    byType.get(mt).push({
      val,
      date: d10,
      ts: parseTimestampMs(r.date) || Date.parse(`${d10}T12:00:00Z`),
      source: r.source || 'METER',
    });
  }

  const intervals = [];
  let totalDelta = 0;
  let primaryType = null;
  for (const [mt, arr] of byType.entries()) {
    if (arr.length < 2) continue;
    arr.sort((a, b) => a.ts - b.ts || a.val - b.val);
    const maxPerDay = MAX_METER_PER_DAY[mt] || 24;
    for (let i = 1; i < arr.length; i++) {
      const prev = arr[i - 1];
      const cur = arr[i];
      const step = cur.val - prev.val;
      if (step <= 0) continue;
      const spanDays = Math.max(1, Math.ceil((Date.parse(`${cur.date}T00:00:00Z`) - Date.parse(`${prev.date}T00:00:00Z`)) / 86400000) || 1);
      if (step > maxPerDay * spanDays) continue;
      intervals.push({
        startDate: prev.date,
        endDate: cur.date,
        startVal: r2(prev.val),
        endVal: r2(cur.val),
        delta: r2(step),
        meterType: mt,
      });
      totalDelta += step;
      if (!primaryType) primaryType = mt;
    }
  }
  return {
    hasInterval: intervals.length > 0,
    totalDelta: r2(totalDelta),
    intervals,
    meterType: primaryType,
  };
}

function buildEvidenceIndex({
  runningCharts = [],
  dailyConditions = [],
  breakdowns = [],
  siteRepairs = [],
  meterReadings = [],
  fuelMeterReadings = [],
  sourceIssues = [],
}) {
  // Key: `${assetId}|${localDate}`
  const rcByAssetDay = new Map();
  for (const rc of runningCharts || []) {
    const aid = posIntOrNull(rc.asset_id);
    const d10 = slstDate10(rc.entry_date);
    if (!aid || !d10) continue;
    const key = `${aid}|${d10}`;
    if (!rcByAssetDay.has(key)) rcByAssetDay.set(key, []);
    rcByAssetDay.get(key).push(rc);
  }

  const condByAssetDay = new Map();
  for (const dc of dailyConditions || []) {
    const aid = posIntOrNull(dc.asset_id);
    const d10 = slstDate10(dc.condition_date);
    if (!aid || !d10) continue;
    const key = `${aid}|${d10}`;
    if (!condByAssetDay.has(key)) condByAssetDay.set(key, []);
    condByAssetDay.get(key).push(dc);
  }

  const bdByAsset = indexByAsset((breakdowns || []).filter((b) => String(b.status || '').toUpperCase() !== 'WAIVED'));
  const srByAsset = indexByAsset(siteRepairs || []);

  // Combine valid meter readings across meter_readings, fuel_meter_readings, and fuel_issues
  const readingsByAsset = new Map();
  const addReading = (aid, val, date, meterType, source) => {
    const id = posIntOrNull(aid);
    const num = numOrNull(val);
    if (!id || num === null || num <= 0 || !date) return;
    if (!readingsByAsset.has(id)) readingsByAsset.set(id, []);
    readingsByAsset.get(id).push({ reading: num, date, meterType, source });
  };

  for (const m of meterReadings || []) {
    addReading(m.asset_id, m.reading, m.reading_date || m.created_at, m.meter_type, m.source || 'METER_READINGS');
  }
  for (const m of fuelMeterReadings || []) {
    addReading(m.asset_id, m.meter_reading, m.reading_date || m.created_at, m.meter_type, m.source || 'FUEL_METER_READINGS');
  }
  for (const fi of sourceIssues || []) {
    if (fi.assetId && fi.meterReading != null && fi.meterReading > 0 && !fi.meterFaulty) {
      addReading(fi.assetId, fi.meterReading, fi.issueDateRaw || fi.localDate, fi.meterType, 'FUEL_ISSUE');
    }
  }

  const meterIntervalsByAsset = new Map();
  for (const [aid, list] of readingsByAsset.entries()) {
    meterIntervalsByAsset.set(aid, computeMeterIntervals(list));
  }

  return { rcByAssetDay, condByAssetDay, bdByAsset, srByAsset, meterIntervalsByAsset };
}

function evaluateAssetDayEvidence(assetId, localDate, evidence) {
  const key = `${assetId}|${localDate}`;
  const rcs = evidence.rcByAssetDay.get(key) || [];
  const conds = evidence.condByAssetDay.get(key) || [];
  const bds = (evidence.bdByAsset.get(assetId) || []).filter((b) => {
    const s = slstDate10(b.breakdown_start);
    const e = b.breakdown_end ? slstDate10(b.breakdown_end) : '9999-12-31';
    return s && s <= localDate && e >= localDate;
  });
  const srs = (evidence.srByAsset.get(assetId) || []).filter((sr) => {
    if (String(sr.corrected_status || sr.status || '').toUpperCase() === 'CANCELLED') return false;
    const s = slstDate10(sr.corrected_started_at || sr.job_start_date || sr.started_at);
    const e = slstDate10(sr.corrected_closed_at || sr.job_close_date || sr.closed_at) || '9999-12-31';
    return s && s <= localDate && e >= localDate;
  });

  // Running chart check
  let rcWorked = false;
  let rcConflict = false;
  let rcSummary = null;
  let rcWorkedUnits = 0;
  let rcClockHours = 0;
  if (rcs.length) {
    const statuses = [];
    for (const r of rcs) {
      const units = Number(r.corrected_worked_units ?? r.worked_units) || 0;
      const hrs = Number(r.corrected_clock_hours ?? r.clock_hours ?? r.normalized_clock_hours) || 0;
      const st = String(r.run_status || '').trim().toUpperCase();
      if (st) statuses.push(st);
      rcWorkedUnits += Math.max(0, units);
      rcClockHours += Math.max(0, hrs);
      if (units > 0 || hrs > 0 || ['RUN', 'RUNNING', 'WORK', 'WORKING', 'ACTIVE'].includes(st)) {
        rcWorked = true;
      }
      if (['BREAKDOWN', 'IDLE', 'BD', 'NOT_WORKING', 'REPAIR', 'UNDER_MAINTENANCE', 'UNDER_REPAIR'].includes(st)) {
        rcConflict = true;
      }
    }
    const parts = [];
    if (rcWorkedUnits > 0) parts.push(`${r1(rcWorkedUnits)} units`);
    if (rcClockHours > 0) parts.push(`${r1(rcClockHours)} hrs`);
    if (!parts.length && statuses.length) parts.push([...new Set(statuses)].join('/'));
    rcSummary = parts.length ? `${rcs.length} entry (${parts.join(', ')})` : `${rcs.length} entry`;
  }

  // Daily condition check
  let condWorked = false;
  let condConflict = false;
  let condSummary = null;
  let condDetails = [];
  if (conds.length) {
    const labels = [];
    for (const c of conds) {
      const ws = String(c.working_status || c.state || '').trim().toUpperCase();
      if (['WORKING', 'RUNNING', 'ACTIVE'].includes(ws)) condWorked = true;
      if (['BREAKDOWN', 'IDLE', 'UNDER_MAINTENANCE', 'UNDER_REPAIR', 'NOT_WORKING'].includes(ws)) {
        condConflict = true;
        condDetails.push(c.breakdown_reason ? `${ws}: ${c.breakdown_reason}` : ws);
      }
      labels.push(ws || 'RECORDED');
    }
    condSummary = [...new Set(labels)].join(', ');
  }

  // Breakdown / site repair conflict check
  const bdConflict = bds.length > 0 || srs.length > 0;
  let workRecordSummary = null;
  if (bds.length || srs.length) {
    const parts = [];
    if (bds.length) parts.push(`Breakdown: ${bds.map((b) => b.job_no || b.jr_no || b.reason || 'Active').slice(0, 2).join('; ')}`);
    if (srs.length) parts.push(`Site Repair: ${srs.map((r) => r.repair_description || r.status || 'Open').slice(0, 2).join('; ')}`);
    workRecordSummary = parts.join(' | ');
  }

  // Interval meter evidence check
  const mi = evidence.meterIntervalsByAsset.get(assetId);
  const matchingInterval = mi && mi.hasInterval
    ? mi.intervals.find((iv) => localDate >= iv.startDate && localDate <= iv.endDate)
    : null;
  const intervalSummary = matchingInterval
    ? `+${r1(matchingInterval.delta)} ${matchingInterval.meterType} (${matchingInterval.startDate} → ${matchingInterval.endDate})`
    : null;

  const hasConflict = condConflict || rcConflict || bdConflict;
  const hasSameDayWork = rcWorked || condWorked;

  let status = 'FUEL-ISSUED-ONLY';
  let resultDetail = 'No linked operating evidence found';
  if (hasConflict) {
    status = 'CONDITION-CONFLICT';
    const reasons = [];
    if (condDetails.length) reasons.push(`Condition ${condDetails.join('; ')}`);
    if (rcConflict) reasons.push('Running chart flagged idle/breakdown');
    if (workRecordSummary) reasons.push(workRecordSummary);
    if (hasSameDayWork) reasons.push('Also has positive running record on same date');
    resultDetail = reasons.join(' · ');
  } else if (hasSameDayWork) {
    status = 'WORK-VERIFIED-SAME-DAY';
    const proof = [];
    if (rcWorked) proof.push(`Running chart ${rcSummary}`);
    if (condWorked) proof.push(`Condition ${condSummary}`);
    resultDetail = proof.join(' · ');
  } else if (matchingInterval) {
    status = 'WORK-VERIFIED-INTERVAL';
    resultDetail = `Interval meter evidence ${intervalSummary} (not proof of exact day)`;
  }

  return {
    status,
    statusLabel: STATUS_LABELS[status] || status,
    hasSameDayWork,
    hasIntervalEvidence: Boolean(matchingInterval),
    hasConflict,
    runningChart: rcSummary,
    dailyCondition: condSummary,
    workRecord: workRecordSummary,
    intervalEvidence: intervalSummary,
    resultDetail,
  };
}

function isIssueInScope(scope, { tankId, operatingProjectId, dispensingProjectId, issueProjectId }) {
  if (!scope || !scope.scoped) return true;
  if (scope.unassigned) return false;
  const allowed = Array.isArray(scope.allowedTankIds) ? scope.allowedTankIds.map(String) : [];
  if (allowed.length > 0) {
    if (tankId && allowed.includes(String(tankId))) return true;
    if (!tankId && scope.projectId != null) {
      const pid = operatingProjectId || issueProjectId || dispensingProjectId;
      return pid != null && Number(pid) === Number(scope.projectId);
    }
    return false;
  }
  if (scope.projectId != null) {
    const pid = operatingProjectId || issueProjectId || dispensingProjectId;
    return pid != null && Number(pid) === Number(scope.projectId);
  }
  return false;
}

function maskCostValue(val, costVisible) {
  return costVisible ? val : null;
}

function generateRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `WFR-${stamp}-${rand}`;
}

/**
 * Core deterministic builder returning the full reconciled Working Fleet report dataset
 * from preloaded DB rows (identical contract for SQLite and PostgreSQL).
 */
function buildWorkingFleetReportDataset({
  fromDate,
  toDate,
  rawIssues = [],
  assets = [],
  assetAliases = [],
  identityMappings = [],
  projects = [],
  sites = [],
  fuelTanks = [],
  assignments = [],
  assetMoves = [],
  allocations = [],
  rateCards = [],
  runningCharts = [],
  dailyConditions = [],
  breakdowns = [],
  siteRepairs = [],
  meterReadings = [],
  fuelMeterReadings = [],
  corrections = [],
  filters = {},
  scope = { scoped: false, unassigned: false, projectId: null, allowedTankIds: null },
  user = null,
  costVisible = true,
  projectFilter = { specified: false, projectId: null, subSiteId: null, invalid: false },
  now = new Date(),
  sourceCutoff = null,
}) {
  const projectsById = new Map(projects.map((p) => [Number(p.id), p]));
  const sitesById = new Map(sites.map((s) => [Number(s.id), s]));
  const tanksById = new Map(fuelTanks.map((t) => [String(t.id), t]));
  const rateCardsByAsset = new Map();
  for (const rc of rateCards || []) {
    const aid = posIntOrNull(rc.asset_id);
    if (aid && !rateCardsByAsset.has(aid)) rateCardsByAsset.set(aid, rc);
  }

  const assetIdx = buildAssetIndexes(assets, assetAliases, identityMappings);
  const assignmentsByAsset = indexByAsset(assignments);
  const movesByAsset = indexByAsset(assetMoves);
  const allocationsByAsset = indexByAsset(allocations);
  const correctionsByIssue = new Map();
  for (const c of corrections || []) {
    const iid = String(c.fuel_issue_id || '');
    if (!iid) continue;
    if (!correctionsByIssue.has(iid)) correctionsByIssue.set(iid, []);
    correctionsByIssue.get(iid).push(c);
  }

  // Detect duplicate issue_no / import_key across non-voided raw issues in range
  const issueNoCounts = new Map();
  const importKeyCounts = new Map();
  for (const fi of rawIssues) {
    const voided = isTruthyFlag(fi.is_voided) || isTruthyFlag(fi.voided);
    if (voided) continue;
    const ino = String(fi.issue_no || '').trim().toUpperCase();
    if (ino) issueNoCounts.set(ino, (issueNoCounts.get(ino) || 0) + 1);
    const ik = String(fi.import_key || '').trim();
    if (ik) importKeyCounts.set(ik, (importKeyCounts.get(ik) || 0) + 1);
  }

  const exceptions = [];
  const pushExc = (exc) => {
    exceptions.push({
      id: `EXC-${exceptions.length + 1}`,
      type: exc.type,
      severity: exc.severity || 'WARNING',
      excludedFromMain: Boolean(exc.excludedFromMain),
      issueId: exc.issueId || null,
      issueNo: exc.issueNo || null,
      localDate: exc.localDate || null,
      assetId: exc.assetId || null,
      assetCode: exc.assetCode || null,
      assetDisplay: exc.assetDisplay || exc.assetCode || '—',
      operatingProjectId: exc.operatingProjectId || null,
      operatingProjectName: exc.operatingProjectName || '—',
      dispensingProjectName: exc.dispensingProjectName || '—',
      litres: exc.litres != null ? r2(exc.litres) : null,
      totalCostLkr: exc.totalCostLkr != null ? maskCostValue(r2(exc.totalCostLkr), costVisible) : null,
      reason: exc.reason || '',
      reviewStatus: exc.reviewStatus || 'OPEN',
    });
  };

  // Pre-filter, classify, attribute, and split qualifying source issues vs exceptions
  const qualifyingPreFilter = [];
  let maxSourceTs = '';
  for (const fi of rawIssues) {
    const localDate = slstDate10(fi.issue_date);
    if (!localDate || localDate < fromDate || localDate > toDate) continue;

    const tsRaw = String(fi.updated_at || fi.issue_date || '');
    if (tsRaw > maxSourceTs) maxSourceTs = tsRaw;

    const tankId = fi.source_tank_id || fi.bulk_tank_id ? String(fi.source_tank_id || fi.bulk_tank_id) : null;
    const tank = tankId ? tanksById.get(tankId) : null;
    const dispensingProjectId = posIntOrNull(tank && tank.project_id) || posIntOrNull(fi.source_project_id);
    const dispensingProject = dispensingProjectId ? projectsById.get(dispensingProjectId) : null;
    const dispensingProjectName = dispensingProject ? dispensingProject.name : (dispensingProjectId ? `Project #${dispensingProjectId}` : null);
    const tankName = tank ? (tank.name || tank.code) : (fi.station_name || null);
    const tankCode = tank ? tank.code : null;
    const issueProjectId = posIntOrNull(fi.target_project_id) || posIntOrNull(fi.project_id) || null;

    const resAsset = resolveCanonicalAsset(fi, assetIdx);
    const asset = resAsset.asset;
    const opSite = resolveOperatingSiteAtDate({
      issue: fi,
      assetId: resAsset.assetId,
      localDate,
      tankProjectId: tank ? posIntOrNull(tank.project_id) : null,
      assignmentsByAsset,
      movesByAsset,
      allocationsByAsset,
      projectsById,
      sitesById,
    });

    // Strict tenancy scope check before recording exceptions or main rows
    if (!isIssueInScope(scope, {
      tankId,
      operatingProjectId: opSite.operatingProjectId,
      dispensingProjectId,
      issueProjectId,
    })) {
      continue;
    }

    const litres = Number(fi.litres) || 0;
    const { unitPriceCents, totalCostCents } = computeIssueCostCents(fi);
    const totalCostLkr = r2(totalCostCents / 100);
    const isVoided = isTruthyFlag(fi.is_voided) || isTruthyFlag(fi.voided);
    const rawCode = String(fi.asset_code || fi.vehicle_ref || '').trim();
    const issueLabel = asset ? resolveVehicleIdentity(asset).display : (rawCode || '—');

    // Voided / reversed issues -> audit exception only
    if (isVoided) {
      pushExc({
        type: 'VOIDED_OR_REVERSED',
        severity: 'INFO',
        excludedFromMain: true,
        issueId: fi.id,
        issueNo: fi.issue_no,
        localDate,
        assetId: resAsset.assetId,
        assetCode: (asset && (asset.ec_code || asset.code)) || rawCode,
        assetDisplay: issueLabel,
        operatingProjectId: opSite.operatingProjectId,
        operatingProjectName: opSite.operatingProjectName,
        dispensingProjectName,
        litres,
        totalCostLkr,
        reason: fi.void_reason ? `Voided: ${fi.void_reason}` : 'Voided or reversed fuel issue',
        reviewStatus: 'EXCLUDED_VOID',
      });
      continue;
    }

    // Zero or negative litres -> exception only
    if (!(litres > 0)) {
      pushExc({
        type: 'NON_POSITIVE_LITRES',
        severity: 'WARNING',
        excludedFromMain: true,
        issueId: fi.id,
        issueNo: fi.issue_no,
        localDate,
        assetId: resAsset.assetId,
        assetCode: (asset && (asset.ec_code || asset.code)) || rawCode,
        assetDisplay: issueLabel,
        operatingProjectId: opSite.operatingProjectId,
        operatingProjectName: opSite.operatingProjectName,
        dispensingProjectName,
        litres,
        totalCostLkr,
        reason: `Fuel issue has non-positive volume (${litres} L)`,
        reviewStatus: 'OPEN',
      });
      continue;
    }

    // Non-machine / transfer / adjustment rows -> exception only
    const nm = isNonMachineFuelRow(fi, asset);
    if (nm.nonMachine) {
      pushExc({
        type: 'NON_MACHINE_EXCLUDED',
        severity: 'INFO',
        excludedFromMain: true,
        issueId: fi.id,
        issueNo: fi.issue_no,
        localDate,
        assetId: resAsset.assetId,
        assetCode: (asset && (asset.ec_code || asset.code)) || rawCode,
        assetDisplay: issueLabel,
        operatingProjectId: opSite.operatingProjectId,
        operatingProjectName: opSite.operatingProjectName,
        dispensingProjectName,
        litres,
        totalCostLkr,
        reason: `Excluded non-machine/transfer/sentinel row (${nm.reason})`,
        reviewStatus: 'EXCLUDED_NON_MACHINE',
      });
      continue;
    }

    // Unmatched or ambiguous canonical asset -> exception only (never invent fake asset!)
    if (!asset || !resAsset.assetId) {
      pushExc({
        type: 'ASSET_UNMATCHED',
        severity: 'HIGH',
        excludedFromMain: true,
        issueId: fi.id,
        issueNo: fi.issue_no,
        localDate,
        assetId: null,
        assetCode: rawCode || null,
        assetDisplay: rawCode || '(missing asset code)',
        operatingProjectId: opSite.operatingProjectId,
        operatingProjectName: opSite.operatingProjectName,
        dispensingProjectName,
        litres,
        totalCostLkr,
        reason: resAsset.ambiguous
          ? `Ambiguous asset reference "${rawCode}" matched multiple assets (${resAsset.matchMethod})`
          : `Could not safely map "${rawCode || fi.asset_id || 'blank'}" to a canonical asset (${resAsset.matchMethod})`,
        reviewStatus: 'OPEN',
      });
      continue;
    }

    // Build normalized qualifying issue record
    const ident = resolveVehicleIdentity(asset);
    const ownership = resolveOwnership(asset);
    const rateCard = rateCardsByAsset.get(resAsset.assetId) || null;
    const cls = classifyAsset(asset, rateCard);
    const fuelType = String(fi.fuel_type || fi.fuel_kind || 'AUTO_DIESEL').trim().toUpperCase();
    const meterReading = numOrNull(fi.meter_reading);
    const meterType = String(fi.meter_type || asset.meter_type || 'HOURS').toUpperCase() === 'KM' ? 'KM' : 'HOURS';
    const meterFaulty = isTruthyFlag(fi.meter_faulty);
    const sourceType = String(fi.source || (tankId ? 'BOWSER' : (isTruthyFlag(fi.is_direct_billed) ? 'DIRECT_BILLED' : (isTruthyFlag(fi.is_manual) ? 'MANUAL' : 'STATION')))).toUpperCase();
    const sourceDiffers = opSite.operatingProjectId != null
      && dispensingProjectId != null
      && Number(opSite.operatingProjectId) !== Number(dispensingProjectId);

    const corrList = correctionsByIssue.get(String(fi.id)) || [];
    const inoUp = String(fi.issue_no || '').trim().toUpperCase();
    const ik = String(fi.import_key || '').trim();
    const isDupRef = (inoUp && (issueNoCounts.get(inoUp) || 0) > 1) || (ik && (importKeyCounts.get(ik) || 0) > 1);

    qualifyingPreFilter.push({
      id: String(fi.id),
      issueNo: fi.issue_no || `SLIP-${String(fi.id).slice(0, 8)}`,
      rawIssueNo: fi.issue_no || null,
      issueDateRaw: fi.issue_date ? String(fi.issue_date) : null,
      issueTs: parseTimestampMs(fi.issue_date) || parseTimestampMs(fi.created_at),
      localDate,
      assetId: resAsset.assetId,
      assetCode: asset.code || asset.ec_code || rawCode,
      ecCode: ident.ec_code || asset.ec_code || null,
      registration: ident.registration || asset.registration || null,
      assetDisplay: ident.display || asset.code,
      assetMatchMethod: resAsset.matchMethod,
      codeMismatch: resAsset.codeMismatch,
      category: cls.categoryDisplay,
      classificationGroup: cls.groupKey,
      classificationLabel: cls.groupLabel,
      broadBucket: cls.broadBucket,
      isVehicle: cls.isVehicle,
      isMachinery: cls.isMachinery,
      isUnclassified: cls.isUnclassified,
      makeModel: [asset.brand, asset.model_no].filter(Boolean).join(' ').trim() || null,
      ownership,
      ownershipLabel: OWNERSHIP_LABELS[ownership] || OWNERSHIP_LABELS.UNKNOWN,
      lifecycleStatus: asset.status || 'active',
      fuelType,
      litres: r2(litres),
      litresRaw: litres,
      unitPriceCents,
      unitPriceLkr: maskCostValue(r2(unitPriceCents / 100), costVisible),
      totalCostCents,
      totalCostLkr: maskCostValue(totalCostLkr, costVisible),
      meterReading: meterReading !== null && meterReading > 0 ? r2(meterReading) : null,
      meterType,
      meterFaulty,
      meterFaultReason: fi.meter_fault_reason || null,
      driverName: String(fi.driver_name || fi.recipient_name || '').trim() || null,
      runningChartNo: fi.running_chart_no || null,
      operatingProjectId: opSite.operatingProjectId,
      operatingProjectCode: opSite.operatingProjectCode,
      operatingProjectName: opSite.operatingProjectName,
      operatingProjectKey: opSite.operatingProjectId != null ? String(opSite.operatingProjectId) : 'UNRESOLVED',
      operatingSiteId: opSite.operatingSiteId,
      operatingSiteName: opSite.operatingSiteName,
      operatingSiteSource: opSite.operatingSiteSource,
      operatingSiteSourceLabel: opSite.operatingSiteSourceLabel,
      siteConfidence: opSite.siteConfidence,
      siteUnresolved: opSite.unresolved,
      fuelSourceTankId: tankId,
      fuelSourceTankCode: tankCode,
      fuelSourceTankName: tankName,
      fuelSourceProjectId: dispensingProjectId,
      fuelSourceProjectName: dispensingProjectName,
      pumpLocation: fi.pump_location || fi.station_name || null,
      sourceType,
      sourceDiffersFromOperating: sourceDiffers,
      isDuplicateRef: isDupRef,
      correctionHistoryCount: corrList.length,
      correctionStatuses: corrList.map((c) => c.status),
      notes: fi.notes || null,
    });
  }

  // Apply user filters (projectId/siteId, category, ownership, fuelType, assetSearch)
  // Note: operationStatus filter is applied right after evidence evaluation!
  const catFilter = String(filters.category || '').trim().toLowerCase();
  const owFilter = String(filters.ownership || '').trim().toUpperCase();
  const fuelFilter = String(filters.fuelType || '').trim().toUpperCase();
  const assetSearchRaw = String(filters.assetSearch || filters.search || '').trim();
  const assetSearchSq = squashCode(assetSearchRaw);
  const assetSearchLc = assetSearchRaw.toLowerCase();
  const opStatusFilter = String(filters.operationStatus || '').trim().toUpperCase();

  // Compute multi-site-day map BEFORE project filter so a cross-site vehicle warned on that date stays flagged accurately
  const sitesByAssetDayAll = new Map();
  for (const row of qualifyingPreFilter) {
    if (row.operatingProjectId == null) continue;
    const key = `${row.assetId}|${row.localDate}`;
    if (!sitesByAssetDayAll.has(key)) sitesByAssetDayAll.set(key, new Set());
    sitesByAssetDayAll.get(key).add(row.operatingProjectId);
  }

  // Build available filter option lists from the scoped pre-filter dataset
  const filterOptions = {
    projects: [...new Map(qualifyingPreFilter
      .filter((r) => r.operatingProjectId != null)
      .map((r) => [r.operatingProjectId, { id: r.operatingProjectId, code: r.operatingProjectCode, name: r.operatingProjectName }])).values()]
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    categories: [...new Set(qualifyingPreFilter.map((r) => r.category).filter(Boolean))].sort(),
    classificationGroups: CLASSIFICATION_GROUPS,
    fuelTypes: [...new Set(qualifyingPreFilter.map((r) => r.fuelType).filter(Boolean))].sort(),
    ownerships: Object.entries(OWNERSHIP_LABELS).map(([key, label]) => ({ key, label })),
    statuses: Object.entries(STATUS_LABELS).map(([key, label]) => ({ key, label })),
  };

  let filteredPre = qualifyingPreFilter.filter((r) => {
    if (projectFilter && projectFilter.specified && !projectFilter.invalid) {
      if (projectFilter.subSiteId != null) {
        if (Number(r.operatingSiteId) !== Number(projectFilter.subSiteId)) return false;
      } else if (projectFilter.projectId != null) {
        if (Number(r.operatingProjectId) !== Number(projectFilter.projectId)) return false;
      }
    }
    if (catFilter) {
      const matchesCat = String(r.category || '').toLowerCase() === catFilter
        || String(r.classificationGroup || '').toLowerCase() === catFilter
        || String(r.broadBucket || '').toLowerCase() === catFilter;
      if (!matchesCat) return false;
    }
    if (owFilter && r.ownership !== owFilter) return false;
    if (fuelFilter && r.fuelType !== fuelFilter) return false;
    if (assetSearchRaw) {
      const hay = [r.assetCode, r.ecCode, r.registration, r.assetDisplay, r.category, r.makeModel, r.driverName, r.issueNo]
        .filter(Boolean).join(' ').toLowerCase();
      const sqHit = assetSearchSq && (
        squashCode(r.assetCode).includes(assetSearchSq)
        || squashCode(r.ecCode).includes(assetSearchSq)
        || squashCode(r.registration).includes(assetSearchSq)
        || squashCode(r.issueNo).includes(assetSearchSq)
      );
      if (!sqHit && !hay.includes(assetSearchLc)) return false;
    }
    return true;
  });

  // Build operational evidence index across the filtered qualifying issues
  const evidenceIdx = buildEvidenceIndex({
    runningCharts,
    dailyConditions,
    breakdowns,
    siteRepairs,
    meterReadings,
    fuelMeterReadings,
    sourceIssues: filteredPre,
  });

  // Evaluate operational evidence per (assetId, localDate)
  const evidenceByAssetDay = new Map();
  for (const r of filteredPre) {
    const key = `${r.assetId}|${r.localDate}`;
    if (!evidenceByAssetDay.has(key)) {
      evidenceByAssetDay.set(key, evaluateAssetDayEvidence(r.assetId, r.localDate, evidenceIdx));
    }
    const ev = evidenceByAssetDay.get(key);
    const multiSites = sitesByAssetDayAll.get(key);
    r.multiSiteDay = Boolean(multiSites && multiSites.size > 1);
    r.operationStatus = ev.status;
    r.operationStatusLabel = ev.statusLabel;
    r.operatingEvidence = ev;
  }

  // Optional operationStatus filter
  if (opStatusFilter) {
    filteredPre = filteredPre.filter((r) => {
      if (opStatusFilter === 'SITE-UNRESOLVED') return r.siteUnresolved;
      if (opStatusFilter === 'FUEL-CONFIRMED') return true;
      return r.operationStatus === opStatusFilter;
    });
  }

  // Sort source issues deterministically chronologically
  const sourceIssues = [...filteredPre].sort((a, b) =>
    a.localDate.localeCompare(b.localDate)
    || a.issueTs - b.issueTs
    || String(a.id).localeCompare(String(b.id))
  );

  // Build per-issue warning/review exceptions on qualifying source issues
  const unclassifiedSeen = new Set();
  for (const r of sourceIssues) {
    if (r.codeMismatch) {
      pushExc({
        type: 'ASSET_CODE_MISMATCH',
        severity: 'WARNING',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: r.operatingProjectId,
        operatingProjectName: r.operatingProjectName,
        dispensingProjectName: r.fuelSourceProjectName,
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: `Fuel slip asset code differs from linked master asset ${r.assetDisplay}`,
      });
    }
    if (r.siteUnresolved) {
      pushExc({
        type: 'SITE_UNRESOLVED',
        severity: 'HIGH',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: null,
        operatingProjectName: 'Unresolved',
        dispensingProjectName: r.fuelSourceProjectName || '—',
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: r.fuelSourceProjectName
          ? `Dispensed from ${r.fuelSourceProjectName} tank, but no explicit destination or dated deployment confirms operating site`
          : 'No explicit destination, dated assignment, movement, or allocation covers this issue date',
      });
    }
    if (r.sourceDiffersFromOperating) {
      pushExc({
        type: 'SOURCE_DIFFERS_FROM_OPERATING',
        severity: 'INFO',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: r.operatingProjectId,
        operatingProjectName: r.operatingProjectName,
        dispensingProjectName: r.fuelSourceProjectName,
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: `Operating site (${r.operatingProjectName}) differs from dispensing tank project (${r.fuelSourceProjectName})`,
      });
    }
    if (r.meterFaulty || r.meterReading == null) {
      pushExc({
        type: 'MISSING_OR_FAULTY_METER',
        severity: r.meterFaulty ? 'WARNING' : 'INFO',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: r.operatingProjectId,
        operatingProjectName: r.operatingProjectName,
        dispensingProjectName: r.fuelSourceProjectName,
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: r.meterFaulty
          ? `Meter declared faulty: ${r.meterFaultReason || 'No reason entered'}`
          : 'No meter reading recorded on fuel issue slip',
      });
    }
    if (r.isDuplicateRef) {
      pushExc({
        type: 'DUPLICATE_ISSUE_REFERENCE',
        severity: 'HIGH',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: r.operatingProjectId,
        operatingProjectName: r.operatingProjectName,
        dispensingProjectName: r.fuelSourceProjectName,
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: `Duplicate issue reference / import key detected (${r.issueNo})`,
      });
    }
    if (r.correctionHistoryCount > 0) {
      pushExc({
        type: 'CORRECTION_HISTORY',
        severity: 'INFO',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: r.operatingProjectId,
        operatingProjectName: r.operatingProjectName,
        dispensingProjectName: r.fuelSourceProjectName,
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: `${r.correctionHistoryCount} correction record(s) logged (${[...new Set(r.correctionStatuses)].join(', ')})`,
      });
    }
    if (r.isUnclassified && !unclassifiedSeen.has(r.assetId)) {
      unclassifiedSeen.add(r.assetId);
      pushExc({
        type: 'UNCLASSIFIED_ASSET',
        severity: 'INFO',
        excludedFromMain: false,
        issueId: r.id,
        issueNo: r.issueNo,
        localDate: r.localDate,
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        operatingProjectId: r.operatingProjectId,
        operatingProjectName: r.operatingProjectName,
        dispensingProjectName: r.fuelSourceProjectName,
        litres: r.litres,
        totalCostLkr: r.totalCostLkr,
        reason: `Asset master category/type is incomplete ("${r.category}"); update asset master for accurate vehicle vs machinery classification`,
      });
    }
  }

  // Daily Asset-Site Register: 1 row per (assetId + localDate + operatingProjectKey)
  const dailyMap = new Map();
  const assetDayEvidenceRows = [];
  const evidenceSeen = new Set();

  for (const r of sourceIssues) {
    const dk = `${r.assetId}|${r.localDate}|${r.operatingProjectKey}`;
    if (!dailyMap.has(dk)) {
      dailyMap.set(dk, {
        key: dk,
        date: r.localDate,
        operatingProjectId: r.operatingProjectId,
        operatingProjectCode: r.operatingProjectCode,
        operatingProjectName: r.operatingProjectName,
        operatingSiteId: r.operatingSiteId,
        operatingSiteName: r.operatingSiteName,
        operatingSiteSource: r.operatingSiteSource,
        operatingSiteSourceLabel: r.operatingSiteSourceLabel,
        siteConfidence: r.siteConfidence,
        siteUnresolved: r.siteUnresolved,
        assetId: r.assetId,
        assetCode: r.assetCode,
        ecCode: r.ecCode,
        registration: r.registration,
        assetDisplay: r.assetDisplay,
        category: r.category,
        classificationGroup: r.classificationGroup,
        broadBucket: r.broadBucket,
        makeModel: r.makeModel,
        ownership: r.ownership,
        ownershipLabel: r.ownershipLabel,
        lifecycleStatus: r.lifecycleStatus,
        fuelTypesSet: new Set(),
        issueCount: 0,
        litresRaw: 0,
        totalCostCents: 0,
        latestMeter: null,
        latestMeterTs: -1,
        meterType: r.meterType,
        meterFaulty: false,
        driversSet: new Set(),
        issueNos: [],
        issueIds: [],
        fuelSourcesSet: new Set(),
        sourceProjectsSet: new Set(),
        multiSiteDay: r.multiSiteDay,
        sourceDiffers: false,
        operationStatus: r.operationStatus,
        operationStatusLabel: r.operationStatusLabel,
        operatingEvidence: r.operatingEvidence,
      });
    }
    const g = dailyMap.get(dk);
    g.fuelTypesSet.add(r.fuelType);
    g.issueCount += 1;
    g.litresRaw += r.litresRaw;
    g.totalCostCents += r.totalCostCents;
    if (r.meterReading != null && r.meterReading > 0 && r.issueTs >= g.latestMeterTs) {
      g.latestMeter = r.meterReading;
      g.latestMeterTs = r.issueTs;
      g.meterType = r.meterType;
    }
    if (r.meterFaulty) g.meterFaulty = true;
    if (r.driverName) g.driversSet.add(r.driverName);
    g.issueNos.push(r.issueNo);
    g.issueIds.push(r.id);
    if (r.fuelSourceTankName) g.fuelSourcesSet.add(r.fuelSourceTankName);
    else if (r.pumpLocation) g.fuelSourcesSet.add(r.pumpLocation);
    else g.fuelSourcesSet.add(r.sourceType);
    if (r.fuelSourceProjectName) g.sourceProjectsSet.add(r.fuelSourceProjectName);
    if (r.sourceDiffersFromOperating) g.sourceDiffers = true;
    if (r.multiSiteDay) g.multiSiteDay = true;

    // Deduplicated asset-day operational evidence & multi-site-day / conflict / no-evidence exceptions
    const adk = `${r.assetId}|${r.localDate}`;
    if (!evidenceSeen.has(adk)) {
      evidenceSeen.add(adk);
      assetDayEvidenceRows.push({
        assetId: r.assetId,
        assetCode: r.assetCode,
        assetDisplay: r.assetDisplay,
        category: r.category,
        date: r.localDate,
        operatingProjectName: r.operatingProjectName,
        fuelIssueSummary: '', // filled below
        runningChart: r.operatingEvidence.runningChart || '—',
        dailyCondition: r.operatingEvidence.dailyCondition || '—',
        workRecord: r.operatingEvidence.workRecord || (r.operatingEvidence.intervalEvidence ? `Interval: ${r.operatingEvidence.intervalEvidence}` : '—'),
        result: r.operationStatus,
        resultLabel: r.operationStatusLabel,
        resultDetail: r.operatingEvidence.resultDetail,
        _litres: 0,
        _slips: 0,
      });
      if (r.multiSiteDay) {
        const sitesList = [...(sitesByAssetDayAll.get(adk) || [])]
          .map((pid) => (projectsById.get(pid) ? projectsById.get(pid).name : `Project #${pid}`))
          .join(', ');
        pushExc({
          type: 'MULTI_SITE_DAY',
          severity: 'WARNING',
          excludedFromMain: false,
          issueId: r.id,
          issueNo: r.issueNo,
          localDate: r.localDate,
          assetId: r.assetId,
          assetCode: r.assetCode,
          assetDisplay: r.assetDisplay,
          operatingProjectId: r.operatingProjectId,
          operatingProjectName: sitesList,
          dispensingProjectName: r.fuelSourceProjectName,
          litres: r.litres,
          totalCostLkr: r.totalCostLkr,
          reason: `Asset attributed to multiple operating sites on ${r.localDate}: ${sitesList}`,
        });
      }
      if (r.operationStatus === 'CONDITION-CONFLICT') {
        pushExc({
          type: 'CONDITION_CONFLICT',
          severity: 'HIGH',
          excludedFromMain: false,
          issueId: r.id,
          issueNo: r.issueNo,
          localDate: r.localDate,
          assetId: r.assetId,
          assetCode: r.assetCode,
          assetDisplay: r.assetDisplay,
          operatingProjectId: r.operatingProjectId,
          operatingProjectName: r.operatingProjectName,
          dispensingProjectName: r.fuelSourceProjectName,
          litres: r.litres,
          totalCostLkr: r.totalCostLkr,
          reason: r.operatingEvidence.resultDetail,
        });
      } else if (r.operationStatus === 'FUEL-ISSUED-ONLY') {
        pushExc({
          type: 'NO_OPERATING_EVIDENCE',
          severity: 'INFO',
          excludedFromMain: false,
          issueId: r.id,
          issueNo: r.issueNo,
          localDate: r.localDate,
          assetId: r.assetId,
          assetCode: r.assetCode,
          assetDisplay: r.assetDisplay,
          operatingProjectId: r.operatingProjectId,
          operatingProjectName: r.operatingProjectName,
          dispensingProjectName: r.fuelSourceProjectName,
          litres: r.litres,
          totalCostLkr: r.totalCostLkr,
          reason: 'Fuel issued without linked running chart, daily condition, or interval meter evidence',
        });
      }
    }
  }

  const evidenceMapForSummary = new Map(assetDayEvidenceRows.map((e) => [`${e.assetId}|${e.date}`, e]));
  for (const r of sourceIssues) {
    const e = evidenceMapForSummary.get(`${r.assetId}|${r.localDate}`);
    if (e) {
      e._litres += r.litresRaw;
      e._slips += 1;
    }
  }
  for (const e of assetDayEvidenceRows) {
    e.fuelIssueSummary = `${e._slips} slip${e._slips === 1 ? '' : 's'} · ${r1(e._litres)} L`;
    delete e._litres;
    delete e._slips;
  }

  const dailyRows = [...dailyMap.values()].map((g) => ({
    key: g.key,
    date: g.date,
    operatingProjectId: g.operatingProjectId,
    operatingProjectCode: g.operatingProjectCode,
    operatingProjectName: g.operatingProjectName,
    operatingSiteId: g.operatingSiteId,
    operatingSiteName: g.operatingSiteName || 'Not recorded',
    operatingSiteSource: g.operatingSiteSource,
    operatingSiteSourceLabel: g.operatingSiteSourceLabel,
    siteConfidence: g.siteConfidence,
    siteUnresolved: g.siteUnresolved,
    assetId: g.assetId,
    assetCode: g.assetCode,
    ecCode: g.ecCode,
    registration: g.registration,
    assetDisplay: g.assetDisplay,
    category: g.category,
    classificationGroup: g.classificationGroup,
    broadBucket: g.broadBucket,
    makeModel: g.makeModel,
    ownership: g.ownership,
    ownershipLabel: g.ownershipLabel,
    lifecycleStatus: g.lifecycleStatus,
    fuelType: [...g.fuelTypesSet].join(', '),
    issueCount: g.issueCount,
    totalLitres: r2(g.litresRaw),
    _litresRaw: g.litresRaw,
    totalCostCents: g.totalCostCents,
    totalCostLkr: maskCostValue(r2(g.totalCostCents / 100), costVisible),
    meterReading: g.latestMeter,
    meterType: g.meterType,
    meterFaulty: g.meterFaulty,
    driverName: g.driversSet.size ? [...g.driversSet].join(', ') : null,
    issueNos: g.issueNos,
    issueIds: g.issueIds,
    fuelSource: [...g.fuelSourcesSet].join(', '),
    fuelSourceProject: g.sourceProjectsSet.size ? [...g.sourceProjectsSet].join(', ') : null,
    multiSiteDay: g.multiSiteDay,
    sourceDiffersFromOperating: g.sourceDiffers,
    operationStatus: g.operationStatus,
    operationStatusLabel: g.operationStatusLabel,
    operatingEvidence: g.operatingEvidence,
    fuelConfirmed: true,
  })).sort((a, b) =>
    a.date.localeCompare(b.date)
    || String(a.operatingProjectName).localeCompare(String(b.operatingProjectName))
    || String(a.assetDisplay).localeCompare(String(b.assetDisplay))
  );

  // Unique Working Vehicles & Machinery List: 1 row per canonical assetId
  const uniqueMap = new Map();
  for (const r of sourceIssues) {
    if (!uniqueMap.has(r.assetId)) {
      uniqueMap.set(r.assetId, {
        assetId: r.assetId,
        assetCode: r.assetCode,
        ecCode: r.ecCode,
        registration: r.registration,
        assetDisplay: r.assetDisplay,
        category: r.category,
        classificationGroup: r.classificationGroup,
        classificationLabel: r.classificationLabel,
        broadBucket: r.broadBucket,
        isVehicle: r.isVehicle,
        isMachinery: r.isMachinery,
        isUnclassified: r.isUnclassified,
        makeModel: r.makeModel,
        ownership: r.ownership,
        ownershipLabel: r.ownershipLabel,
        lifecycleStatus: r.lifecycleStatus,
        firstFuelDate: r.localDate,
        lastFuelDate: r.localDate,
        activeDaysSet: new Set(),
        sitesSet: new Map(), // projectKey -> name
        issueCount: 0,
        litresRaw: 0,
        totalCostCents: 0,
        latestMeter: null,
        latestMeterTs: -1,
        latestMeterDate: null,
        meterType: r.meterType,
        latestDriver: null,
        latestDriverTs: -1,
        siteUnresolvedCount: 0,
        dayStatusMap: new Map(),
      });
    }
    const u = uniqueMap.get(r.assetId);
    if (r.localDate < u.firstFuelDate) u.firstFuelDate = r.localDate;
    if (r.localDate > u.lastFuelDate) u.lastFuelDate = r.localDate;
    u.activeDaysSet.add(r.localDate);
    if (r.operatingProjectId != null) u.sitesSet.set(r.operatingProjectKey, r.operatingProjectName);
    else u.siteUnresolvedCount += 1;
    u.issueCount += 1;
    u.litresRaw += r.litresRaw;
    u.totalCostCents += r.totalCostCents;
    // Latest meter strictly by timestamp (NEVER MAX(reading)!)
    if (r.meterReading != null && r.meterReading > 0 && r.issueTs >= u.latestMeterTs) {
      u.latestMeter = r.meterReading;
      u.latestMeterTs = r.issueTs;
      u.latestMeterDate = r.localDate;
      u.meterType = r.meterType;
    }
    if (r.driverName && r.issueTs >= u.latestDriverTs) {
      u.latestDriver = r.driverName;
      u.latestDriverTs = r.issueTs;
    }
    if (!u.dayStatusMap.has(r.localDate)) u.dayStatusMap.set(r.localDate, r.operationStatus);
  }

  const uniqueAssets = [...uniqueMap.values()].map((u) => {
    const activeDays = u.activeDaysSet.size;
    let sameDayVerifiedDays = 0;
    let intervalVerifiedDays = 0;
    let fuelOnlyDays = 0;
    let conflictDays = 0;
    for (const st of u.dayStatusMap.values()) {
      if (st === 'CONDITION-CONFLICT') conflictDays++;
      else if (st === 'WORK-VERIFIED-SAME-DAY') sameDayVerifiedDays++;
      else if (st === 'WORK-VERIFIED-INTERVAL') intervalVerifiedDays++;
      else fuelOnlyDays++;
    }
    const mi = evidenceIdx.meterIntervalsByAsset.get(u.assetId);
    let opStatus = 'FUEL-ISSUED-ONLY';
    if (conflictDays > 0) opStatus = 'CONDITION-CONFLICT';
    else if (sameDayVerifiedDays > 0) opStatus = 'WORK-VERIFIED-SAME-DAY';
    else if (intervalVerifiedDays > 0 || (mi && mi.hasInterval)) opStatus = 'WORK-VERIFIED-INTERVAL';

    return {
      assetId: u.assetId,
      assetCode: u.assetCode,
      ecCode: u.ecCode,
      registration: u.registration,
      assetDisplay: u.assetDisplay,
      category: u.category,
      classificationGroup: u.classificationGroup,
      classificationLabel: u.classificationLabel,
      broadBucket: u.broadBucket,
      isVehicle: u.isVehicle,
      isMachinery: u.isMachinery,
      isUnclassified: u.isUnclassified,
      makeModel: u.makeModel,
      ownership: u.ownership,
      ownershipLabel: u.ownershipLabel,
      lifecycleStatus: u.lifecycleStatus,
      firstFuelDate: u.firstFuelDate,
      lastFuelDate: u.lastFuelDate,
      activeDays,
      sitesVisited: u.sitesSet.size,
      historicalSites: [...u.sitesSet.values()].sort(),
      hasUnresolvedSite: u.siteUnresolvedCount > 0,
      issueCount: u.issueCount,
      totalLitres: r2(u.litresRaw),
      _litresRaw: u.litresRaw,
      totalCostCents: u.totalCostCents,
      totalCostLkr: maskCostValue(r2(u.totalCostCents / 100), costVisible),
      avgLitresPerDay: activeDays > 0 ? r2(u.litresRaw / activeDays) : 0,
      latestMeter: u.latestMeter,
      latestMeterDate: u.latestMeterDate,
      meterType: u.meterType,
      meterIntervalDelta: mi && mi.hasInterval ? mi.totalDelta : null,
      latestDriver: u.latestDriver,
      operationStatus: opStatus,
      operationStatusLabel: STATUS_LABELS[opStatus] || opStatus,
      sameDayVerifiedDays,
      intervalVerifiedDays,
      fuelOnlyDays,
      conflictDays,
      fuelConfirmed: true,
    };
  }).sort((a, b) => String(a.assetDisplay).localeCompare(String(b.assetDisplay)));

  // Site-Wise Working Fleet Register
  const siteMap = new Map();
  for (const r of sourceIssues) {
    const sk = r.operatingProjectKey;
    if (!siteMap.has(sk)) {
      siteMap.set(sk, {
        projectKey: sk,
        projectId: r.operatingProjectId,
        projectCode: r.operatingProjectCode || 'UNRES',
        projectName: r.operatingProjectName,
        unresolved: r.siteUnresolved,
        vehiclesSet: new Set(),
        machinerySet: new Set(),
        unclassifiedSet: new Set(),
        assetsAllSet: new Set(),
        activeDatesSet: new Set(),
        issueCount: 0,
        litresRaw: 0,
        totalCostCents: 0,
        firstFuelDate: r.localDate,
        lastFuelDate: r.localDate,
        assetsMap: new Map(),
      });
    }
    const s = siteMap.get(sk);
    s.assetsAllSet.add(r.assetId);
    if (r.isVehicle) s.vehiclesSet.add(r.assetId);
    else if (r.isMachinery) s.machinerySet.add(r.assetId);
    else s.unclassifiedSet.add(r.assetId);
    s.activeDatesSet.add(r.localDate);
    s.issueCount += 1;
    s.litresRaw += r.litresRaw;
    s.totalCostCents += r.totalCostCents;
    if (r.localDate < s.firstFuelDate) s.firstFuelDate = r.localDate;
    if (r.localDate > s.lastFuelDate) s.lastFuelDate = r.localDate;

    if (!s.assetsMap.has(r.assetId)) {
      s.assetsMap.set(r.assetId, {
        assetId: r.assetId,
        assetCode: r.assetCode,
        ecCode: r.ecCode,
        registration: r.registration,
        assetDisplay: r.assetDisplay,
        category: r.category,
        broadBucket: r.broadBucket,
        ownershipLabel: r.ownershipLabel,
        firstFuelDate: r.localDate,
        lastFuelDate: r.localDate,
        activeDaysSet: new Set(),
        issueCount: 0,
        litresRaw: 0,
        totalCostCents: 0,
      });
    }
    const sa = s.assetsMap.get(r.assetId);
    if (r.localDate < sa.firstFuelDate) sa.firstFuelDate = r.localDate;
    if (r.localDate > sa.lastFuelDate) sa.lastFuelDate = r.localDate;
    sa.activeDaysSet.add(r.localDate);
    sa.issueCount += 1;
    sa.litresRaw += r.litresRaw;
    sa.totalCostCents += r.totalCostCents;
  }

  const siteSummary = [...siteMap.values()].map((s) => ({
    projectKey: s.projectKey,
    projectId: s.projectId,
    projectCode: s.projectCode,
    projectName: s.projectName,
    unresolved: s.unresolved,
    distinctVehicles: s.vehiclesSet.size,
    distinctMachinery: s.machinerySet.size,
    distinctUnclassified: s.unclassifiedSet.size,
    totalUniqueAssets: s.assetsAllSet.size,
    distinctActiveDays: s.activeDatesSet.size,
    issueCount: s.issueCount,
    totalLitres: r2(s.litresRaw),
    _litresRaw: s.litresRaw,
    totalCostCents: s.totalCostCents,
    totalCostLkr: maskCostValue(r2(s.totalCostCents / 100), costVisible),
    firstFuelDate: s.firstFuelDate,
    lastFuelDate: s.lastFuelDate,
    assets: [...s.assetsMap.values()].map((sa) => ({
      assetId: sa.assetId,
      assetCode: sa.assetCode,
      ecCode: sa.ecCode,
      registration: sa.registration,
      assetDisplay: sa.assetDisplay,
      category: sa.category,
      broadBucket: sa.broadBucket,
      ownershipLabel: sa.ownershipLabel,
      firstFuelDate: sa.firstFuelDate,
      lastFuelDate: sa.lastFuelDate,
      activeDays: sa.activeDaysSet.size,
      issueCount: sa.issueCount,
      totalLitres: r2(sa.litresRaw),
      totalCostCents: sa.totalCostCents,
      totalCostLkr: maskCostValue(r2(sa.totalCostCents / 100), costVisible),
    })).sort((a, b) => b.totalLitres - a.totalLitres || String(a.assetDisplay).localeCompare(String(b.assetDisplay))),
  })).sort((a, b) => (a.unresolved === b.unresolved ? b.totalLitres - a.totalLitres : (a.unresolved ? 1 : -1)));

  // Day-Wise Site Activity Summary (calendar-style daily view)
  const daySiteMap = new Map();
  const companyDayAssets = new Map();
  for (const r of sourceIssues) {
    const k = `${r.localDate}|${r.operatingProjectKey}`;
    if (!daySiteMap.has(k)) {
      daySiteMap.set(k, {
        key: k,
        date: r.localDate,
        projectKey: r.operatingProjectKey,
        projectId: r.operatingProjectId,
        projectCode: r.operatingProjectCode || 'UNRES',
        projectName: r.operatingProjectName,
        vehiclesSet: new Set(),
        machinerySet: new Set(),
        unclassifiedSet: new Set(),
        assetsSet: new Set(),
        multiSiteAssetsSet: new Set(),
        issueCount: 0,
        litresRaw: 0,
        totalCostCents: 0,
      });
    }
    const ds = daySiteMap.get(k);
    ds.assetsSet.add(r.assetId);
    if (r.isVehicle) ds.vehiclesSet.add(r.assetId);
    else if (r.isMachinery) ds.machinerySet.add(r.assetId);
    else ds.unclassifiedSet.add(r.assetId);
    if (r.multiSiteDay) ds.multiSiteAssetsSet.add(r.assetId);
    ds.issueCount += 1;
    ds.litresRaw += r.litresRaw;
    ds.totalCostCents += r.totalCostCents;

    if (!companyDayAssets.has(r.localDate)) companyDayAssets.set(r.localDate, new Set());
    companyDayAssets.get(r.localDate).add(r.assetId);
  }

  const dailySiteSummary = [...daySiteMap.values()].map((ds) => ({
    key: ds.key,
    date: ds.date,
    projectKey: ds.projectKey,
    projectId: ds.projectId,
    projectCode: ds.projectCode,
    projectName: ds.projectName,
    vehicles: ds.vehiclesSet.size,
    machinery: ds.machinerySet.size,
    unclassified: ds.unclassifiedSet.size,
    totalUniqueAssets: ds.assetsSet.size,
    companyWideDistinctAssetsOnDate: (companyDayAssets.get(ds.date) || new Set()).size,
    multiSiteAssets: ds.multiSiteAssetsSet.size,
    issueCount: ds.issueCount,
    totalLitres: r2(ds.litresRaw),
    totalCostCents: ds.totalCostCents,
    totalCostLkr: maskCostValue(r2(ds.totalCostCents / 100), costVisible),
  })).sort((a, b) => a.date.localeCompare(b.date) || String(a.projectName).localeCompare(String(b.projectName)));

  // Classification breakdown (Section 7)
  const classificationSummary = CLASSIFICATION_GROUPS.map((grp) => {
    const items = uniqueAssets.filter((u) => u.classificationGroup === grp.key);
    return {
      groupKey: grp.key,
      groupLabel: grp.label,
      assetCount: items.length,
      activeDays: items.reduce((s, x) => s + x.activeDays, 0),
      issueCount: items.reduce((s, x) => s + x.issueCount, 0),
      totalLitres: r2(items.reduce((s, x) => s + x._litresRaw, 0)),
      totalCostCents: items.reduce((s, x) => s + x.totalCostCents, 0),
      totalCostLkr: maskCostValue(r2(items.reduce((s, x) => s + x.totalCostCents, 0) / 100), costVisible),
    };
  });
  const hiredAssets = uniqueAssets.filter((u) => u.ownership === 'HIRED');
  const hiredCrossCut = {
    groupKey: 'HIRED_LEASED_CROSS_CUT',
    groupLabel: 'Hired / Leased Fleet (cross-cut subset of above)',
    assetCount: hiredAssets.length,
    activeDays: hiredAssets.reduce((s, x) => s + x.activeDays, 0),
    issueCount: hiredAssets.reduce((s, x) => s + x.issueCount, 0),
    totalLitres: r2(hiredAssets.reduce((s, x) => s + x._litresRaw, 0)),
    totalCostCents: hiredAssets.reduce((s, x) => s + x.totalCostCents, 0),
    totalCostLkr: maskCostValue(r2(hiredAssets.reduce((s, x) => s + x.totalCostCents, 0) / 100), costVisible),
  };

  // Ownership breakdown
  const ownershipSummary = Object.entries(OWNERSHIP_LABELS).map(([key, label]) => {
    const items = uniqueAssets.filter((u) => u.ownership === key);
    return {
      ownership: key,
      ownershipLabel: label,
      assetCount: items.length,
      issueCount: items.reduce((s, x) => s + x.issueCount, 0),
      totalLitres: r2(items.reduce((s, x) => s + x._litresRaw, 0)),
      totalCostLkr: maskCostValue(r2(items.reduce((s, x) => s + x.totalCostCents, 0) / 100), costVisible),
    };
  }).filter((x) => x.assetCount > 0 || x.ownership === 'OWNED' || x.ownership === 'HIRED');

  // Optional Section 10: Registered Fleet Without Fuel Activity
  const activeAssetIds = new Set(uniqueAssets.map((u) => u.assetId));
  const noFuelAssets = assets
    .filter((a) => !isNonMachineAssetRecord(a))
    .filter((a) => !activeAssetIds.has(Number(a.id)))
    .filter((a) => {
      if (scope && scope.scoped) {
        if (scope.unassigned) return false;
        if (scope.projectId != null && Number(a.current_project_id) !== Number(scope.projectId)) return false;
      }
      if (projectFilter && projectFilter.specified && !projectFilter.invalid && projectFilter.projectId != null) {
        if (Number(a.current_project_id) !== Number(projectFilter.projectId)) return false;
      }
      return true;
    })
    .map((a) => {
      const ident = resolveVehicleIdentity(a);
      const cls = classifyAsset(a, rateCardsByAsset.get(Number(a.id)) || null);
      const proj = a.current_project_id ? projectsById.get(Number(a.current_project_id)) : null;
      return {
        assetId: Number(a.id),
        assetCode: a.code || a.ec_code,
        ecCode: ident.ec_code,
        registration: ident.registration,
        assetDisplay: ident.display,
        category: cls.categoryDisplay,
        classificationGroup: cls.groupKey,
        broadBucket: cls.broadBucket,
        makeModel: [a.brand, a.model_no].filter(Boolean).join(' ').trim() || null,
        ownership: resolveOwnership(a),
        ownershipLabel: OWNERSHIP_LABELS[resolveOwnership(a)],
        lifecycleStatus: a.status || 'active',
        currentProjectName: proj ? proj.name : 'Unassigned',
        status: 'No fuel activity recorded in the selected period',
      };
    })
    .sort((a, b) => String(a.assetDisplay).localeCompare(String(b.assetDisplay)));

  // Exception counts by type
  const exceptionCounts = {};
  for (const e of exceptions) {
    exceptionCounts[e.type] = (exceptionCounts[e.type] || 0) + 1;
  }

  // Executive Summary KPIs
  const totalLitresRaw = sourceIssues.reduce((s, r) => s + r.litresRaw, 0);
  const totalCostCents = sourceIssues.reduce((s, r) => s + r.totalCostCents, 0);
  const totalAssetDays = assetDayEvidenceRows.length; // distinct (assetId, localDate)
  const totalSiteAssetDays = dailyRows.length; // distinct (assetId, localDate, operatingProjectKey)
  const distinctActiveDates = companyDayAssets.size;
  const resolvedSitesCount = siteSummary.filter((s) => !s.unresolved).length;

  const summary = {
    uniqueAssets: uniqueAssets.length,
    uniqueVehicles: uniqueAssets.filter((u) => u.isVehicle).length,
    uniqueMachinery: uniqueAssets.filter((u) => u.isMachinery).length,
    uniqueUnclassified: uniqueAssets.filter((u) => u.isUnclassified).length,
    totalAssetDays,
    totalSiteAssetDays,
    distinctActiveCalendarDays: distinctActiveDates,
    activeSitesCount: resolvedSitesCount,
    hasUnresolvedSites: siteSummary.some((s) => s.unresolved),
    totalFuelIssues: sourceIssues.length,
    totalLitres: r2(totalLitresRaw),
    totalCostCents,
    totalCostLkr: maskCostValue(r2(totalCostCents / 100), costVisible),
    avgLitresPerIssue: sourceIssues.length > 0 ? r2(totalLitresRaw / sourceIssues.length) : 0,
    avgActiveAssetsPerDay: distinctActiveDates > 0 ? r2(totalAssetDays / distinctActiveDates) : 0,
    assetsWithSameDayEvidence: uniqueAssets.filter((u) => u.operationStatus === 'WORK-VERIFIED-SAME-DAY').length,
    assetsWithIntervalEvidenceOnly: uniqueAssets.filter((u) => u.operationStatus === 'WORK-VERIFIED-INTERVAL').length,
    assetsFuelIssuedOnly: uniqueAssets.filter((u) => u.operationStatus === 'FUEL-ISSUED-ONLY').length,
    assetsWithConditionConflict: uniqueAssets.filter((u) => u.operationStatus === 'CONDITION-CONFLICT').length,
    unmatchedFuelAssetCount: exceptionCounts.ASSET_UNMATCHED || 0,
    unresolvedOperatingSiteIssueCount: sourceIssues.filter((r) => r.siteUnresolved).length,
    unresolvedOperatingSiteAssetCount: uniqueAssets.filter((u) => u.hasUnresolvedSite).length,
    excludedVoidedCount: exceptionCounts.VOIDED_OR_REVERSED || 0,
    excludedNonMachineCount: exceptionCounts.NON_MACHINE_EXCLUDED || 0,
    excludedNonPositiveCount: exceptionCounts.NON_POSITIVE_LITRES || 0,
    multiSiteDayCount: exceptionCounts.MULTI_SITE_DAY || 0,
    sourceDiffersCount: exceptionCounts.SOURCE_DIFFERS_FROM_OPERATING || 0,
    noFuelRegisteredFleetCount: noFuelAssets.length,
    costVisible,
  };

  // Internal reconciliation verification across all sheets
  const sumDailyIssues = dailyRows.reduce((s, r) => s + r.issueCount, 0);
  const sumAssetIssues = uniqueAssets.reduce((s, r) => s + r.issueCount, 0);
  const sumSiteIssues = siteSummary.reduce((s, r) => s + r.issueCount, 0);
  const sumDailyLitres = r2(dailyRows.reduce((s, r) => s + r._litresRaw, 0));
  const sumAssetLitres = r2(uniqueAssets.reduce((s, r) => s + r._litresRaw, 0));
  const sumSiteLitres = r2(siteSummary.reduce((s, r) => s + r._litresRaw, 0));
  const sumDailyCost = dailyRows.reduce((s, r) => s + r.totalCostCents, 0);
  const sumAssetCost = uniqueAssets.reduce((s, r) => s + r.totalCostCents, 0);
  const sumSiteCost = siteSummary.reduce((s, r) => s + r.totalCostCents, 0);
  const sourceLitresRounded = r2(totalLitresRaw);

  const reconciliation = {
    issuesMatch: sourceIssues.length === sumDailyIssues && sumDailyIssues === sumAssetIssues && sumAssetIssues === sumSiteIssues,
    litresMatch: Math.abs(sourceLitresRounded - sumDailyLitres) <= 0.05
      && Math.abs(sourceLitresRounded - sumAssetLitres) <= 0.05
      && Math.abs(sourceLitresRounded - sumSiteLitres) <= 0.05,
    costMatch: totalCostCents === sumDailyCost && sumDailyCost === sumAssetCost && sumAssetCost === sumSiteCost,
    sourceIssues: sourceIssues.length,
    dailyIssues: sumDailyIssues,
    assetIssues: sumAssetIssues,
    siteIssues: sumSiteIssues,
    sourceLitres: sourceLitresRounded,
    dailyLitres: sumDailyLitres,
    assetLitres: sumAssetLitres,
    siteLitres: sumSiteLitres,
    sourceCostCents: totalCostCents,
    dailyCostCents: sumDailyCost,
    assetCostCents: sumAssetCost,
    siteCostCents: sumSiteCost,
  };
  reconciliation.ok = reconciliation.issuesMatch && reconciliation.litresMatch && reconciliation.costMatch;

  // Strip internal _litresRaw fields from public JSON payloads
  const cleanDailyRows = dailyRows.map(({ _litresRaw, ...rest }) => rest);
  const cleanUniqueAssets = uniqueAssets.map(({ _litresRaw, ...rest }) => rest);
  const cleanSiteSummary = siteSummary.map(({ _litresRaw, ...rest }) => rest);

  const runMeta = {
    runId: generateRunId(now),
    reportName: 'Fuel-Confirmed Working Fleet Register',
    reportVersion: REPORT_VERSION,
    generatedAt: now.toISOString(),
    generatedAtSlst: `${slstDate10(now)} ${new Date(now.getTime() + 330 * 60000).toISOString().slice(11, 19)} SLST`,
    fromDate,
    toDate,
    sourceCutoff: sourceCutoff || maxSourceTs || null,
    filters: {
      projectId: projectFilter && projectFilter.specified ? (projectFilter.projectId ?? projectFilter.raw) : null,
      subSiteId: projectFilter && projectFilter.subSiteId ? projectFilter.subSiteId : null,
      category: filters.category || null,
      ownership: filters.ownership || null,
      fuelType: filters.fuelType || null,
      assetSearch: assetSearchRaw || null,
      operationStatus: opStatusFilter || null,
    },
    user: user ? { id: user.id, username: user.username, name: user.full_name || user.username } : null,
    scope: {
      scoped: Boolean(scope && scope.scoped),
      projectId: scope && scope.projectId != null ? scope.projectId : null,
      allowedTankIds: scope && Array.isArray(scope.allowedTankIds) ? scope.allowedTankIds : null,
      unassigned: Boolean(scope && scope.unassigned),
    },
    costVisible,
    totals: {
      qualifyingIssues: sourceIssues.length,
      uniqueAssets: uniqueAssets.length,
      totalAssetDays,
      totalSiteAssetDays,
      activeSites: resolvedSitesCount,
      totalLitres: sourceLitresRounded,
      totalCostLkr: maskCostValue(r2(totalCostCents / 100), costVisible),
      exceptionsCount: exceptions.length,
    },
  };

  return {
    runMeta,
    summary,
    reconciliation,
    filterOptions,
    classificationSummary,
    hiredCrossCut,
    ownershipSummary,
    dailyRows: cleanDailyRows,
    uniqueAssets: cleanUniqueAssets,
    siteSummary: cleanSiteSummary,
    dailySiteSummary,
    evidenceRows: assetDayEvidenceRows,
    exceptions,
    exceptionCounts,
    noFuelAssets,
    sourceIssues,
  };
}

function paginateRows(rows = [], page = 1, pageSize = 50, maxPageSize = 500) {
  const safePage = Math.max(1, parseInt(page, 10) || 1);
  const safeSize = Math.max(1, Math.min(maxPageSize, parseInt(pageSize, 10) || 50));
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const clampedPage = Math.min(safePage, totalPages);
  const start = (clampedPage - 1) * safeSize;
  return {
    rows: rows.slice(start, start + safeSize),
    pagination: {
      page: clampedPage,
      pageSize: safeSize,
      total,
      totalPages,
      hasPrev: clampedPage > 1,
      hasNext: clampedPage < totalPages,
    },
  };
}

function sortRows(rows = [], sortBy, sortDir = 'asc', allowedFields = {}) {
  const key = allowedFields[sortBy] || Object.values(allowedFields)[0];
  if (!key) return rows;
  const mult = String(sortDir || 'asc').toLowerCase() === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => {
    const av = a[key];
    const bv = b[key];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * mult;
    return String(av).localeCompare(String(bv)) * mult;
  });
}

function parseDateRangeParams(query = {}, now = new Date()) {
  const def = resolveDefaultDateRange(now);
  const rawFrom = query.fromDate || query.from_date || query.from || def.fromDate;
  const rawTo = query.toDate || query.to_date || query.to || def.toDate;
  const fromDate = String(rawFrom).trim().slice(0, 10);
  const toDate = String(rawTo).trim().slice(0, 10);
  if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) {
    const err = new Error('fromDate and toDate must be valid YYYY-MM-DD dates');
    err.status = 400;
    throw err;
  }
  if (fromDate > toDate) {
    const err = new Error('fromDate must be on or before toDate');
    err.status = 400;
    throw err;
  }
  return { fromDate, toDate };
}

module.exports = {
  REPORT_VERSION,
  NON_MACHINE_CODE_RE,
  NON_MACHINE_TEXT_RE,
  CLASSIFICATION_GROUPS,
  OWNERSHIP_LABELS,
  STATUS_LABELS,
  ATTRIBUTION_LABELS,
  slstDate10,
  todaySlst,
  addIsoDays,
  isValidIsoDate,
  resolveDefaultDateRange,
  isNonMachineFuelRow,
  isNonMachineAssetRecord,
  resolveOwnership,
  classifyAsset,
  buildAssetIndexes,
  resolveCanonicalAsset,
  resolveOperatingSiteAtDate,
  computeMeterIntervals,
  buildEvidenceIndex,
  evaluateAssetDayEvidence,
  isIssueInScope,
  buildWorkingFleetReportDataset,
  paginateRows,
  sortRows,
  parseDateRangeParams,
  r1,
  r2,
  r3,
};
