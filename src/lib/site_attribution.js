'use strict';

/**
 * Canonical Transaction-Level Site Attribution & Vehicle Transfer History Helper
 *
 * Enforces two core invariants across WorkshopOne + Fuel + Hire + Hydraulic:
 *   1. Strict Site Filter Parsing: Accepts `project_id` / `projectId` / `site_id` / `siteId`
 *      (numeric ID or exact project code). Invalid / unknown filters are flagged `invalid: true`
 *      so callers return explicit 0 totals & empty lists — NEVER falling back to all vehicles.
 *   2. Point-in-Time Historical Attribution (`resolveSiteAtDate`):
 *      Determines which project/site a vehicle was deployed at on a specific transaction date,
 *      using the deterministic precedence chain:
 *        explicit -> parent_jc / parent_jr -> assignment_history (fleet_asset_assignments)
 *        -> same_month_fuel (fuel_issues + fuel_tanks) -> same_month_bill (fleet_bills)
 *        -> asset_moves -> site_store -> site_text_match -> fallback_asset_current -> unassigned
 */

const { get, all, run } = require('../db');

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}/;

function normSiteText(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isoDate10(raw) {
  if (!raw) return null;
  const s = String(raw).trim().slice(0, 10);
  return ISO_DATE_RE.test(s) ? s : null;
}

function dayBefore(iso) {
  const d10 = isoDate10(iso);
  if (!d10) return null;
  const dt = new Date(`${d10}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

// Conservative site text aliases matched against canonical projects in this database.
// Values are preferred project names/codes so matching stays safe across databases.
const SITE_TEXT_CANONICAL_ALIASES = {
  badalgama: ['Badalgama Plant', 'Badalgama'],
  badalgamaws: ['Badalgama Plant', 'Badalgama'],
  badalgamaplant: ['Badalgama Plant', 'Badalgama'],
  badalgamacentral: ['Badalgama Plant', 'Badalgama'],
  cep03: ['CEP-03 Project'],
  centralexpressway: ['CEP-03 Project'],
  cep03e: ['CEP-03 E Package', 'CEP-03 E SITE'],
  cep03f: ['CEP-03 F (Galagedara)', 'Galagedara Site'],
  cep03w: ['CEP-03 Wadakada'],
  wadakada: ['CEP-03 Wadakada', 'Wadakada CEP-3'],
  galagedara: ['CEP-03 F (Galagedara)', 'Galagedara Site'],
  batticaloa: ['Batticaloa Project', 'ICDP Batti Lot-02'],
  batticoloa: ['Batticaloa Project', 'ICDP Batti Lot-02'],
  ruwanwella: ['Ruwanwella', 'Ruwanwella Water Project'],
  ruwanwellasite: ['Ruwanwella', 'Ruwanwella Water Project'],
  marawila: ['Marawila', 'Marawila Road Project'],
  muthur: ['Mutur Plant', 'Muthur Plant'],
  mutur: ['Mutur Plant', 'Muthur Plant'],
  kilinochchi: ['Kilinochchi Project'],
  inginimitiya: ['Inginimitiya', 'Iginimitiya Project'],
  iginimitiya: ['Iginimitiya Project', 'Inginimitiya'],
  iginimitiyaproject: ['Iginimitiya Project', 'Inginimitiya'],
  mannarama: ['Mannarama', 'Mannarama I road Lot-05 site'],
  gampaha: ['Gampaha', 'Gampaha bridge site'],
  awissawella: ['Awissawella', 'Awissawella Project'],
  ambanpola: ['Ambanpola'],
  kotugoda: ['Kotugoda', 'Kotugoda bridge site'],
  karaitivu: ['Karaitivu'],
  pallamoya: ['Pallam Oya'],
  mundalamaestate: ['Mundalam Estate'],
  mundalamestate: ['Mundalam Estate'],
  ho: ['Head office'],
  headoffice: ['Head office'],
  katana: ['Auto Bacs Katana'],
};

function buildProjectTextIndex(dbHandle = null) {
  const queryAll = dbHandle
    ? (sql, ...p) => dbHandle.prepare(sql).all(...p)
    : (sql, ...p) => all(sql, ...p);

  const projects = queryAll('SELECT id, code, name FROM projects');
  const byId = new Map();
  const byNorm = new Map();
  const byExactName = new Map();

  for (const p of projects) {
    byId.set(Number(p.id), p);
    if (p.name) {
      byExactName.set(String(p.name).trim().toLowerCase(), Number(p.id));
      const nk = normSiteText(p.name);
      if (nk && !byNorm.has(nk)) byNorm.set(nk, Number(p.id));
    }
    if (p.code) {
      const ck = normSiteText(p.code);
      if (ck && !byNorm.has(ck)) byNorm.set(ck, Number(p.id));
    }
  }

  // Pre-bind alias map to actual existing project IDs in this DB
  const aliasToId = new Map();
  for (const [aliasKey, candidateNames] of Object.entries(SITE_TEXT_CANONICAL_ALIASES)) {
    for (const cand of candidateNames) {
      const hit = byExactName.get(cand.toLowerCase()) || byNorm.get(normSiteText(cand));
      if (hit) {
        aliasToId.set(aliasKey, hit);
        break;
      }
    }
  }

  return { projects, byId, byNorm, aliasToId };
}

function matchSiteText(rawText, index) {
  const k = normSiteText(rawText);
  if (!k || !index) return null;
  if (index.byNorm.has(k)) return index.byNorm.get(k);
  if (index.aliasToId.has(k)) return index.aliasToId.get(k);
  return null;
}

/**
 * Strictly parse a project/site filter from query/options object.
 * Accepts `project_id`, `projectId`, `site_id`, `siteId` (numeric ID, `site:<id>`, or exact project code).
 *
 * Returns:
 *   - `{ specified: false, projectId: null, subSiteId: null, invalid: false }` -> All Sites genuinely requested
 *   - `{ specified: true,  projectId: <int>, subSiteId: <int|null>, invalid: false }` -> Valid Site filter
 *   - `{ specified: true,  projectId: null, subSiteId: null, invalid: true, raw }` -> Invalid filter (NEVER fall back to all fleet!)
 */
function parseStrictProjectFilter(src = {}, { allowAllKeyword = true } = {}) {
  const q = src || {};
  const rawVal =
    q.project_id !== undefined && q.project_id !== null && String(q.project_id).trim() !== ''
      ? q.project_id
      : (q.projectId !== undefined && q.projectId !== null && String(q.projectId).trim() !== ''
          ? q.projectId
          : (q.site_id !== undefined && q.site_id !== null && String(q.site_id).trim() !== ''
              ? q.site_id
              : (q.siteId !== undefined && q.siteId !== null && String(q.siteId).trim() !== ''
                  ? q.siteId
                  : null)));

  if (rawVal === null) {
    return { specified: false, projectId: null, subSiteId: null, invalid: false, raw: null };
  }

  const s = String(rawVal).trim();
  if (!s || (allowAllKeyword && s.toUpperCase() === 'ALL')) {
    return { specified: false, projectId: null, subSiteId: null, invalid: false, raw: s };
  }

  // Handle `site:<id>` notation (sub-site inside projects.sites)
  const siteMatch = /^site:(\d+)$/i.exec(s);
  if (siteMatch) {
    const subId = Number(siteMatch[1]);
    try {
      const sub = get('SELECT id, project_id FROM sites WHERE id = ?', subId);
      if (sub && sub.project_id) {
        return { specified: true, projectId: Number(sub.project_id), subSiteId: subId, invalid: false, raw: s };
      }
    } catch (_) {}
    return { specified: true, projectId: null, subSiteId: subId, invalid: true, raw: s };
  }

  // Positive integer project ID
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isInteger(n) && n > 0) {
      return { specified: true, projectId: n, subSiteId: null, invalid: false, raw: s };
    }
    return { specified: true, projectId: null, subSiteId: null, invalid: true, raw: s };
  }

  // Exact project code or name lookup (prevents NaN bypass when caller sends 'WCP' or 'PALO')
  try {
    const proj = get(
      'SELECT id FROM projects WHERE UPPER(TRIM(COALESCE(code, \'\'))) = UPPER(?) OR UPPER(TRIM(name)) = UPPER(?) LIMIT 1',
      s,
      s
    );
    if (proj && proj.id) {
      return { specified: true, projectId: Number(proj.id), subSiteId: null, invalid: false, raw: s };
    }
  } catch (_) {}

  return { specified: true, projectId: null, subSiteId: null, invalid: true, raw: s };
}

/**
 * Resolve the project/site where `assetId` was located on `txDate` (point-in-time).
 * Safe to call inside any write endpoint (Services, Job Cards, Store Issues, Oil, General,
 * Tyre/Battery, Outsourcing, Hiring Revenue, Driver Costs, Hydraulic Invoices).
 */
function resolveSiteAtDate(assetId, txDate = null, opts = {}) {
  const {
    explicitProjectId = null,
    jobCardId = null,
    jobRequestId = null,
    physicalStoreId = null,
    siteText = null,
  } = opts || {};

  // 1. Explicit project_id chosen by user (e.g. backdated entry or form selection)
  if (explicitProjectId != null && explicitProjectId !== '') {
    const pid = Number(explicitProjectId);
    if (Number.isInteger(pid) && pid > 0) {
      return { project_id: pid, project_id_source: 'explicit' };
    }
  }

  // 2. Parent Job Card / Job Request
  if (jobCardId != null && Number(jobCardId) > 0) {
    try {
      const jc = get('SELECT project_id FROM job_cards WHERE id = ?', Number(jobCardId));
      if (jc && jc.project_id) {
        return { project_id: Number(jc.project_id), project_id_source: 'parent_jc' };
      }
    } catch (_) {}
  }
  if (jobRequestId != null && Number(jobRequestId) > 0) {
    try {
      const jr = get('SELECT project_id FROM job_requests WHERE id = ?', Number(jobRequestId));
      if (jr && jr.project_id) {
        return { project_id: Number(jr.project_id), project_id_source: 'parent_jr' };
      }
    } catch (_) {}
  }

  const aid = assetId != null && Number(assetId) > 0 ? Number(assetId) : null;
  const d = isoDate10(txDate) || todayIso();
  const ym = d.slice(0, 7);

  if (aid) {
    // 3. Point-in-time dated deployment span in fleet_asset_assignments
    try {
      const assign = get(`
        SELECT project_id
          FROM fleet_asset_assignments
         WHERE asset_id = ?
           AND project_id IS NOT NULL
           AND substr(start_date, 1, 10) <= ?
           AND (end_date IS NULL OR substr(end_date, 1, 10) >= ?)
         ORDER BY CASE WHEN end_date IS NULL THEN 0 ELSE 1 END,
                  substr(start_date, 1, 10) DESC,
                  rowid DESC
         LIMIT 1
      `, aid, d, d);
      if (assign && assign.project_id) {
        return { project_id: Number(assign.project_id), project_id_source: 'assignment_history' };
      }
    } catch (_) {}

    // 4. Nearest / same-month fuel tank site
    try {
      const nearFuel = get(`
        SELECT COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) AS pid
          FROM fuel_issues fi
          LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
         WHERE fi.asset_id = ?
           AND COALESCE(fi.is_voided, fi.voided, 0) = 0
           AND substr(fi.issue_date, 1, 7) = ?
           AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) IS NOT NULL
         ORDER BY ABS(julianday(substr(fi.issue_date, 1, 10)) - julianday(?)) ASC, fi.id DESC
         LIMIT 1
      `, aid, ym, d);
      if (nearFuel && nearFuel.pid) {
        return { project_id: Number(nearFuel.pid), project_id_source: 'same_month_fuel' };
      }
    } catch (_) {}

    // 5. Same-month hire bill site
    try {
      const bill = get(`
        SELECT project_id
          FROM fleet_bills
         WHERE asset_id = ?
           AND period_key = ?
           AND status != 'VOID'
           AND project_id IS NOT NULL
         ORDER BY id DESC
         LIMIT 1
      `, aid, ym);
      if (bill && bill.project_id) {
        return { project_id: Number(bill.project_id), project_id_source: 'same_month_bill' };
      }
    } catch (_) {}

    // 6. Point-in-time asset_moves replay
    try {
      const moves = all(
        'SELECT move_date, from_project_id, to_project_id FROM asset_moves WHERE asset_id = ? ORDER BY move_date ASC, id ASC',
        aid
      );
      if (moves.length) {
        let at = moves[0].from_project_id || null;
        for (const m of moves) {
          if (String(m.move_date || '').slice(0, 10) <= d) at = m.to_project_id || null;
          else break;
        }
        if (at) {
          return { project_id: Number(at), project_id_source: 'asset_moves' };
        }
      }
    } catch (_) {}
  }

  // 7. Physical site store link (only when store belongs to a specific project, NOT Central Main Store)
  if (physicalStoreId != null && Number(physicalStoreId) > 0) {
    try {
      const sl = get('SELECT project_id FROM store_locations WHERE id = ? AND project_id IS NOT NULL', Number(physicalStoreId));
      if (sl && sl.project_id) {
        return { project_id: Number(sl.project_id), project_id_source: 'site_store' };
      }
    } catch (_) {}
  }

  // 8. Free-text site name match
  if (siteText && String(siteText).trim()) {
    try {
      const idx = buildProjectTextIndex();
      const matched = matchSiteText(siteText, idx);
      if (matched) {
        return { project_id: matched, project_id_source: 'site_text_match' };
      }
    } catch (_) {}
  }

  // 9. Last resort fallback: asset's current/home project
  if (aid) {
    try {
      const a = get('SELECT current_project_id, home_project_id FROM assets WHERE id = ?', aid);
      const fallbackPid = a ? (a.current_project_id || a.home_project_id || null) : null;
      if (fallbackPid) {
        return { project_id: Number(fallbackPid), project_id_source: 'fallback_asset_current' };
      }
    } catch (_) {}
  }

  return { project_id: null, project_id_source: 'unassigned' };
}

/**
 * Keep `fleet_asset_assignments` continuously synchronized whenever a vehicle changes project
 * (via Machine Page edit, Operations Move, or Asset Transfer). Never crashes if table is absent
 * in lightweight test schemas.
 */
function syncVehicleSiteTransfer({
  assetId,
  fromProjectId = null,
  toProjectId = null,
  moveDate = null,
  actorId = null,
  note = null,
} = {}) {
  const aid = Number(assetId);
  if (!Number.isInteger(aid) || aid <= 0) return false;
  const fromPid = fromProjectId != null && Number(fromProjectId) > 0 ? Number(fromProjectId) : null;
  const toPid = toProjectId != null && Number(toProjectId) > 0 ? Number(toProjectId) : null;
  if (fromPid === toPid) return false;

  try {
    const hasFaa = get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fleet_asset_assignments'");
    if (!hasFaa) return false;

    const effDate = isoDate10(moveDate) || todayIso();
    const prevEnd = dayBefore(effDate) || effDate;

    // Close any open assignment(s) for this asset
    run(`
      UPDATE fleet_asset_assignments
         SET end_date = CASE WHEN substr(start_date, 1, 10) <= ? THEN ? ELSE substr(start_date, 1, 10) END,
             updated_at = datetime('now')
       WHERE asset_id = ?
         AND end_date IS NULL
    `, prevEnd, prevEnd, aid);

    // If vehicle moved to a real project, open the new continuous deployment span
    if (toPid) {
      const asset = get('SELECT code, ec_code FROM assets WHERE id = ?', aid);
      const proj = get('SELECT id, code FROM projects WHERE id = ?', toPid);
      const id = `assign-mv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      run(`
        INSERT INTO fleet_asset_assignments (
          id, asset_id, asset_code, project_id, project_code,
          start_date, end_date, billing_type, origin, note,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'WET', 'MOVE_SYNC', ?, ?, datetime('now'), datetime('now'))
      `,
      id,
      aid,
      asset ? (asset.ec_code || asset.code || `AST-${aid}`) : `AST-${aid}`,
      toPid,
      proj ? (proj.code || null) : null,
      effDate,
      note || 'Synced from asset site move',
      actorId || null);
    }
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  normSiteText,
  isoDate10,
  dayBefore,
  buildProjectTextIndex,
  matchSiteText,
  parseStrictProjectFilter,
  resolveSiteAtDate,
  syncVehicleSiteTransfer,
};
