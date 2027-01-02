'use strict';

const { hasCap } = require('../auth');
const { resolveVehicleIdentity } = require('../vehicle_label');
const { generateUniqueDocNo } = require('./v2_helpers');

function httpError(status, message, data) {
  return Object.assign(new Error(message), { status, data });
}

const SLST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Current calendar date (YYYY-MM-DD) in Asia/Colombo (SLST = UTC+05:30, no DST).
 * Timezone-independent: identical under TZ=UTC and TZ=Asia/Colombo.
 */
function slstToday(now = new Date()) {
  const dt = now instanceof Date ? now : new Date(now);
  return new Date(dt.getTime() + SLST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Current timestamp string (YYYY-MM-DD HH:MM:SS) in Asia/Colombo (UTC+05:30).
 */
function slstTimestamp(now = new Date()) {
  const dt = now instanceof Date ? now : new Date(now);
  return new Date(dt.getTime() + SLST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

const isAdminUser = (user) => Boolean(user?.roles?.includes('admin'));

function priceOperations({ get }) {
  const DEFAULT_PRICES_CENTS = {
    AUTO_DIESEL: 38200,
    SUPER_DIESEL: 47800,
    PETROL_92: 39900,
    PETROL_95: 47500,
    KEROSENE: 28500,
  };
  
  function todayLocalStr(now = new Date()) {
    return slstToday(now);
  }
  
  function normalizeFuelType(raw) {
    return String(raw || 'AUTO_DIESEL').trim().toUpperCase();
  }
  
  async function resolvePriceDetail(fuelType = 'AUTO_DIESEL', date = null) {
    const ft = normalizeFuelType(fuelType);
    const targetDate = date ? String(date).trim().slice(0, 10) : todayLocalStr();
    let row = (await get(`
      SELECT * FROM fuel_prices
       WHERE UPPER(COALESCE(fuel_type, fuel_kind)) = ? AND effective_date <= ?
       ORDER BY effective_date DESC, id DESC LIMIT 1
    `, ft, targetDate));
  
    if (!row) {
      row = (await get(`
        SELECT * FROM fuel_prices
         WHERE UPPER(COALESCE(fuel_type, fuel_kind)) = ?
         ORDER BY effective_date ASC, id ASC LIMIT 1
      `, ft));
    }
  
    if (row) {
      return {
        fuelType: ft,
        pricePerLitreCents: Number(row.price_per_litre_cents) || Math.round(Number(row.price_per_litre || 0) * 100),
        effectiveDate: row.effective_date,
        source: row.source || row.notes || 'Fuel Tariff Table',
        isFallback: false,
      };
    }
  
    return {
      fuelType: ft,
      pricePerLitreCents: DEFAULT_PRICES_CENTS[ft] || 38200,
      effectiveDate: null,
      source: 'Default Tariff Baseline',
      isFallback: true,
    };
  }
  
  async function getCurrentPrice(fuelType = 'AUTO_DIESEL', date = null) {
    return (await resolvePriceDetail(fuelType, date)).pricePerLitreCents;
  }
  
  async function getActivePriceMap(date = null) {
    const out = {};
    for (const ft of Object.keys(DEFAULT_PRICES_CENTS)) {
      out[ft] = (await resolvePriceDetail(ft, date));
    }
    return out;
  }
  
  async function isMeterEnforcementEnabled() {
    try {
      const r = (await get("SELECT value FROM settings WHERE key = 'fuel.require_meter_or_faulty'"));
      return !(r && r.value === '0');
    } catch (_) {
      return true;
    }
  }
  return { resolvePriceDetail, getCurrentPrice, getActivePriceMap, isMeterEnforcementEnabled };
}

function stockOperations(repo, prices) {
  const { get, all, run, tx } = repo;

  async function getTank(tankId) {
    return (await get('SELECT * FROM fuel_tanks WHERE id = ?', String(tankId)));
  }
  
  async function getAllTanks() {
    return (await all(`
      SELECT t.*, p.name AS project_name, p.code AS project_code, a.ec_code AS bowser_code
        FROM fuel_tanks t
        LEFT JOIN projects p ON p.id = t.project_id
        LEFT JOIN assets a ON a.id = t.bowser_asset_id
       ORDER BY t.active DESC, t.name ASC
    `));
  }
  
  async function lockTanksOrdered(tankIds, txRepo = null) {
    const q = txRepo || repo;
    const uniqueSorted = [...new Set((tankIds || []).filter(Boolean).map(String))].sort();
    const locked = new Map();
    for (const id of uniqueSorted) {
      const row = await q.get('SELECT * FROM fuel_tanks WHERE id = ? FOR UPDATE', id);
      if (row) locked.set(id, row);
    }
    return locked;
  }

  async function deductStock(tankId, litres, { allowNegative = false, txRepo = null } = {}) {
    if (!tankId || !litres || litres <= 0) return;
    const num = Number(litres);
    if (!Number.isFinite(num) || num <= 0) return;

    const exec = async (q) => {
      const tank = await q.get(
        'SELECT id, code, name, current_litres FROM fuel_tanks WHERE id = ? FOR UPDATE',
        String(tankId)
      );
      if (!tank) {
        throw httpError(404, `Bulk tank not found: ${tankId}`);
      }
      const available = Number(tank.current_litres) || 0;
      if (!allowNegative && available + 1e-6 < num) {
        const availDisp = Math.round(available * 100) / 100;
        const reqDisp = Math.round(num * 100) / 100;
        throw httpError(
          409,
          `Insufficient fuel balance in tank ${tank.name || tank.code || tankId}: available ${availDisp} L, requested ${reqDisp} L.`,
          { code: 'INSUFFICIENT_TANK_BALANCE', tankId: String(tankId), availableLitres: available, requestedLitres: num }
        );
      }
      const nextBalance = Math.round((available - num) * 1000) / 1000;
      await q.run(`
        UPDATE fuel_tanks
           SET current_litres = ?,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `, nextBalance, String(tankId));
      return nextBalance;
    };

    if (txRepo) return exec(txRepo);
    return tx((t) => exec(t || repo));
  }

  async function restoreStock(tankId, litres, { txRepo = null } = {}) {
    if (!tankId || !litres || litres <= 0) return;
    const num = Number(litres);
    if (!Number.isFinite(num) || num <= 0) return;

    const exec = async (q) => {
      const tank = await q.get(
        'SELECT id, current_litres FROM fuel_tanks WHERE id = ? FOR UPDATE',
        String(tankId)
      );
      if (!tank) {
        throw httpError(404, `Bulk tank not found: ${tankId}`);
      }
      const nextBalance = Math.round(((Number(tank.current_litres) || 0) + num) * 1000) / 1000;
      await q.run(`
        UPDATE fuel_tanks
           SET current_litres = ?,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `, nextBalance, String(tankId));
      return nextBalance;
    };

    if (txRepo) return exec(txRepo);
    return tx((t) => exec(t || repo));
  }
  
  async function hasDipReconcileCols() {
    return true;
  }
  
  async function getDipVarianceThreshold() {
    try {
      const row = (await get("SELECT value FROM settings WHERE key = 'fuel.dip_variance_threshold_litres'"));
      const n = row ? Number(row.value) : NaN;
      return Number.isFinite(n) && n > 0 ? n : 50;
    } catch (_) {
      return 50;
    }
  }
  
  async function recordDip({ tankId, dipLitres, recordedBy, note, dipType = 'PHYSICAL_DIP', dipDate = null }) {
    const physical = Number(dipLitres);
    if (isNaN(physical) || physical < 0) { const e = new Error('Physical dip litres must be zero or positive'); e.status = 400; throw e; }

    const dipId = `dip-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const rawType = String(dipType || 'PHYSICAL_DIP').trim().toUpperCase();
    const normType = ['OPENING_STOCK', 'RECONCILIATION', 'PHYSICAL_DIP'].includes(rawType) ? rawType : 'PHYSICAL_DIP';
    const isOpening = normType === 'OPENING_STOCK';
    const effDate = dipDate ? String(dipDate).trim().slice(0, 10) : slstToday();

    return (await tx(async (txRepo) => {
      const q = txRepo || repo;
      const tank = await q.get('SELECT * FROM fuel_tanks WHERE id = ? FOR UPDATE', String(tankId));
      if (!tank) { const e = new Error(`Bulk tank not found: ${tankId}`); e.status = 404; throw e; }

      const computed = Number(tank.current_litres) || 0;
      const variance = Math.round((physical - computed) * 1000) / 1000;

      if ((await hasDipReconcileCols())) {
        await q.run(`
          INSERT INTO fuel_tank_dips (
            id, tank_id, dip_litres, computed_balance, variance_litres, dip_date, note, recorded_by,
            dip_type, reconciled, reconciled_at, reconciled_by, reconciled_note
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP::text ELSE NULL END,
            ?, ?
          )
        `,
          dipId, String(tankId), physical, computed, variance, effDate, note || null, recordedBy || 1,
          normType, isOpening ? 1 : 0, isOpening ? 1 : 0,
          isOpening ? (recordedBy || 1) : null,
          isOpening ? (note || 'Opening stock calibration') : null
        );
      } else {
        await q.run(`
          INSERT INTO fuel_tank_dips (
            id, tank_id, dip_litres, computed_balance, variance_litres, dip_date, note, recorded_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, dipId, String(tankId), physical, computed, variance, effDate, note || null, recordedBy || 1);
      }

      // Update tank current litres to physical reading after dip verification
      await q.run(`
        UPDATE fuel_tanks
           SET current_litres = ?,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `, physical, String(tankId));

      return {
        id: dipId,
        tank_id: tankId,
        dip_type: normType,
        dip_litres: physical,
        computed_balance: computed,
        variance_litres: variance,
        dip_date: effDate,
        reconciled: isOpening ? 1 : 0,
      };
    }));
  }
  
  async function getReconciliationSummary({ allowedTankIds = null } = {}) {
    const threshold = (await getDipVarianceThreshold());
    const allTanks = (await getAllTanks()).filter((t) => t.active !== 0);
    const tanks = Array.isArray(allowedTankIds)
      ? allTanks.filter((t) => allowedTankIds.includes(String(t.id)))
      : allTanks;
  
    const tankIds = new Set(tanks.map((t) => String(t.id)));
    const zeroStockTanks = tanks.filter((t) => (Number(t.current_litres) || 0) <= 0);
    const lowStockTanks = tanks.filter((t) => {
      const cap = Number(t.capacity_litres) || 0;
      const cur = Number(t.current_litres) || 0;
      return cap > 0 && cur > 0 && (cur / cap) < 0.2;
    });
  
    const hasCols = (await hasDipReconcileCols());
    const unresolvedSql = hasCols
      ? `SELECT td.*, t.code AS tank_code, t.name AS tank_name, t.project_id,
                p.name AS project_name, COALESCE(u.full_name, u.username) AS recorder_name
           FROM fuel_tank_dips td
           JOIN fuel_tanks t ON t.id = td.tank_id
           LEFT JOIN projects p ON p.id = t.project_id
           LEFT JOIN users u ON u.id = td.recorded_by
          WHERE ABS(td.variance_litres) > ?
            AND COALESCE(td.reconciled, 0) = 0
            AND COALESCE(td.dip_type, 'PHYSICAL_DIP') <> 'OPENING_STOCK'
          ORDER BY td.dip_date DESC`
      : `SELECT td.*, t.code AS tank_code, t.name AS tank_name, t.project_id,
                p.name AS project_name, COALESCE(u.full_name, u.username) AS recorder_name
           FROM fuel_tank_dips td
           JOIN fuel_tanks t ON t.id = td.tank_id
           LEFT JOIN projects p ON p.id = t.project_id
           LEFT JOIN users u ON u.id = td.recorded_by
          WHERE ABS(td.variance_litres) > ?
          ORDER BY td.dip_date DESC`;
  
    const unresolvedDips = (await all(unresolvedSql, threshold)).filter((d) => tankIds.has(String(d.tank_id)));
  
    const recentDips = (await all(`
      SELECT td.*, t.code AS tank_code, t.name AS tank_name,
             COALESCE(u.full_name, u.username) AS recorder_name,
             COALESCE(ru.full_name, ru.username) AS reconciler_name
        FROM fuel_tank_dips td
        JOIN fuel_tanks t ON t.id = td.tank_id
        LEFT JOIN users u ON u.id = td.recorded_by
        LEFT JOIN users ru ON ru.id = td.reconciled_by
       ORDER BY td.dip_date DESC
       LIMIT 40
    `)).filter((d) => tankIds.has(String(d.tank_id)));
  
    return {
      threshold_litres: threshold,
      counts: {
        total_tanks: tanks.length,
        zero_stock_count: zeroStockTanks.length,
        low_stock_count: lowStockTanks.length,
        unresolved_dip_count: unresolvedDips.length,
        healthy_count: tanks.length - zeroStockTanks.length - lowStockTanks.length,
      },
      zero_stock_tanks: zeroStockTanks,
      unresolved_dips: unresolvedDips,
      recent_dips: recentDips,
    };
  }
  
  async function reconcileDip({ dipId, userId, note }) {
    const dip = (await get('SELECT * FROM fuel_tank_dips WHERE id = ?', String(dipId)));
    if (!dip) {
      const err = new Error(`Tank dip record not found: ${dipId}`);
      err.status = 404;
      throw err;
    }
    const cleanNote = String(note || '').trim();
    if (cleanNote.length < 3) {
      const err = new Error('Reconciliation note must be at least 3 characters');
      err.status = 400;
      throw err;
    }
    if (!(await hasDipReconcileCols())) {
      throw new Error('fuel_tank_dips reconciliation columns missing; run migration 078');
    }
    (await run(`
      UPDATE fuel_tank_dips
         SET reconciled = 1,
             reconciled_at = CURRENT_TIMESTAMP::text,
             reconciled_by = ?,
             reconciled_note = ?
       WHERE id = ?
    `, userId || 1, cleanNote, String(dipId)));
  
    return (await get('SELECT * FROM fuel_tank_dips WHERE id = ?', String(dipId)));
  }
  
  async function bulkSetOpeningStock(items, userId) {
    if (!Array.isArray(items) || !items.length) {
      const err = new Error('items must be a non-empty array');
      err.status = 400;
      throw err;
    }
    if (items.length > 100) {
      const err = new Error('Cannot update more than 100 tanks in a single batch');
      err.status = 400;
      throw err;
    }
    const results = (await tx(async () => {
      const out = [];
      for (const it of items) {
        const tankId = String(it && (it.tankId || it.tank_id) || '').trim();
        const val = Number(it && (it.openingLitres != null ? it.openingLitres : it.opening_litres));
        if (!tankId || isNaN(val) || val < 0) {
          const err = new Error(`Invalid opening stock payload for tank "${tankId}"`);
          err.status = 400;
          throw err;
        }
        out.push((await recordDip({
          tankId,
          dipLitres: val,
          recordedBy: userId || 1,
          note: (it.note && String(it.note).trim()) || 'Opening stock calibration',
          dipType: 'OPENING_STOCK',
        })));
      }
      return out;
    }));
    return { updated_count: results.length, results };
  }
  
  async function recordBulkDelivery({ tankId, litres, fuelType, supplier, invoiceNumber, costCents, deliveryDate, receivedBy, note }) {
    const vol = Number(litres);
    if (isNaN(vol) || vol <= 0) throw httpError(400, 'Delivery volume must be greater than 0 litres');

    const deliveryId = `deliv-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const effDate = deliveryDate ? String(deliveryDate).trim().slice(0, 10) : slstToday();

    return (await tx(async (txRepo) => {
      const q = txRepo || repo;
      const tank = await q.get('SELECT * FROM fuel_tanks WHERE id = ? FOR UPDATE', String(tankId));
      if (!tank) throw httpError(404, `Bulk tank not found: ${tankId}`);

      const effFuelType = String(fuelType || tank.fuel_type || 'AUTO_DIESEL').trim().toUpperCase();
      let resolvedCostCents = Number(costCents) > 0 ? Math.round(Number(costCents)) : 0;
      if (!resolvedCostCents) {
        let unitCents = 0;
        try {
          if (prices && typeof prices.getCurrentPrice === 'function') {
            unitCents = Number(await prices.getCurrentPrice(effFuelType, effDate)) || 0;
          }
        } catch (_) {}
        if (!unitCents) {
          const row = await q.get(
            `SELECT price_per_litre_cents FROM fuel_prices
              WHERE UPPER(COALESCE(fuel_type, fuel_kind)) = ?
              ORDER BY (CASE WHEN effective_date <= ? THEN 0 ELSE 1 END) ASC, effective_date DESC, id DESC LIMIT 1`,
            effFuelType, effDate
          );
          unitCents = Number(row && row.price_per_litre_cents) || 0;
        }
        if (unitCents > 0) {
          resolvedCostCents = Math.round(vol * unitCents);
        }
      }

      await q.run(`
        INSERT INTO fuel_bulk_deliveries (
          id, tank_id, litres, fuel_type, supplier, invoice_number, cost_cents, delivery_date, status, received_by, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DELIVERED', ?, ?)
      `, deliveryId, String(tankId), vol, effFuelType,
         supplier || 'Ceylon Petroleum Corporation (Ceypetco)', invoiceNumber || null,
         resolvedCostCents, effDate,
         receivedBy || 1, note || null);

      const newBalance = await restoreStock(tankId, vol, { txRepo: q });

      return {
        id: deliveryId,
        tank_id: tankId,
        litres: vol,
        delivery_date: effDate,
        cost_cents: resolvedCostCents,
        new_balance: newBalance,
      };
    }));
  }
  return { getTank, getAllTanks, lockTanksOrdered, deductStock, restoreStock, recordDip, getDipVarianceThreshold, getReconciliationSummary, reconcileDip, bulkSetOpeningStock, recordBulkDelivery };
}

function scopeOperations({ get, all }) {
  async function getFuelScope(user) {
    if (!user) {
      return {
        isAdmin: false,
        isGlobal: false,
        scoped: true,
        unassigned: true,
        projectId: null,
        tankId: null,
        allowedTankIds: [],
        hideStock: true,
        fuelRole: null,
        isPumpOnly: false,
        isRequesterOnly: false,
      };
    }
  
    const admin = isAdminUser(user);
    const roles = user.roles || [];
  
    // Always read latest scope columns from DB if user.id exists so admin updates take effect immediately
    let dbRow = null;
    if (user.id) {
      try {
        dbRow = (await get('SELECT project_id, bulk_tank_id, hide_stock, fuel_role FROM users WHERE id = ?', user.id));
      } catch (_) {}
    }
  
    const projectId = dbRow && dbRow.project_id != null
      ? Number(dbRow.project_id)
      : (user.project_id != null ? Number(user.project_id) : null);
    const tankId = dbRow && dbRow.bulk_tank_id
      ? String(dbRow.bulk_tank_id)
      : (user.bulk_tank_id ? String(user.bulk_tank_id) : null);
    const fuelRole = (dbRow && dbRow.fuel_role) || user.fuel_role || null;
    const hideStock = !admin && Boolean((dbRow && dbRow.hide_stock) || user.hide_stock);
  
    if (admin) {
      return {
        isAdmin: true,
        isGlobal: true,
        scoped: false,
        unassigned: false,
        projectId,
        tankId,
        allowedTankIds: null, // null = all active tanks
        hideStock: false,
        fuelRole,
        isPumpOnly: false,
        isRequesterOnly: false,
      };
    }
  
    const hasAllSitesCap = hasCap(user, 'fuel.all_sites');
    const isStrictRole = roles.includes('pump_operator')
      || roles.includes('fuel_requester')
      || fuelRole === 'SITE_OPERATOR'
      || fuelRole === 'WORKSHOP_FUEL';
  
    // Non-admins are strictly scoped if they hold a site-scoped role/fuel_role,
    // OR if they have a project_id / bulk_tank_id assigned and do NOT hold `fuel.all_sites`.
    const scoped = isStrictRole || (!hasAllSitesCap && (projectId != null || tankId != null));
  
    let resolvedProjectId = projectId;
    let allowedTankIds = null;
  
    if (scoped) {
      const tankSet = new Set();
      if (tankId) {
        const t = (await get('SELECT id, project_id FROM fuel_tanks WHERE id = ? AND active = TRUE', tankId));
        if (t) {
          tankSet.add(String(t.id));
          if (resolvedProjectId == null && t.project_id != null) {
            resolvedProjectId = Number(t.project_id);
          }
        } else {
          // Keep assigned tankId even if inactive/not yet created so cross-tank checks still fail closed
          tankSet.add(String(tankId));
        }
      } else if (resolvedProjectId != null) {
        const projTanks = (await all('SELECT id FROM fuel_tanks WHERE project_id = ? AND active = TRUE', resolvedProjectId));
        for (const pt of projTanks) tankSet.add(String(pt.id));
      }
      allowedTankIds = Array.from(tankSet);
    }
  
    const unassigned = scoped && resolvedProjectId == null && (!allowedTankIds || allowedTankIds.length === 0);
  
    const canIssueOrRefill = hasCap(user, 'fuel.issue', 'fuel.tanks.refill');
    const canRequest = hasCap(user, 'fuel.transport.request', 'fuel.request');
    const hasAnalyticsOrAdmin = hasAllSitesCap
      || hasCap(user, 'fuel.reports.view', 'fuel.prices.view', 'fuel.alerts.view', 'fuel.approve_request', 'fuel.approve_site_request', 'fuel.approve_correction', 'fuel.tanks.manage');
  
    const isPumpOnly = (roles.includes('pump_operator') && !hasAllSitesCap)
      || fuelRole === 'SITE_OPERATOR'
      || (canIssueOrRefill && !canRequest && !hasAnalyticsOrAdmin);
  
    const isRequesterOnly = (roles.includes('fuel_requester') && !canIssueOrRefill && !hasAllSitesCap)
      || (canRequest && !canIssueOrRefill && !hasAnalyticsOrAdmin);
  
    return {
      isAdmin: false,
      isGlobal: !scoped,
      scoped,
      unassigned,
      projectId: resolvedProjectId,
      tankId: tankId || (allowedTankIds && allowedTankIds.length === 1 ? allowedTankIds[0] : null),
      allowedTankIds,
      hideStock,
      fuelRole,
      isPumpOnly,
      isRequesterOnly,
    };
  }
  
  /**
   * Mask current_litres on a tank object if hideStock applies to this user.
   */
  function maskTankForUser(tank, scopeOrUser) {
    if (!tank) return null;
    const scope = scopeOrUser;
    if (!scope.hideStock) return tank;
    return {
      ...tank,
      current_litres: null,
      hide_stock: true,
    };
  }
  
  /**
   * Ensure the specified tank is within the user's assigned scope.
   */
  async function assertTankInScope(user, targetTankId, actionLabel = 'access this fuel tank') {
    const scope = (await getFuelScope(user));
    if (!scope.scoped) return scope;
    if (scope.unassigned) {
      throw httpError(403, `No fuel site or tank assigned to your account. Contact an Administrator before attempting to ${actionLabel}.`);
    }
    if (!targetTankId) {
      throw httpError(403, `A valid assigned site tank is required to ${actionLabel}.`);
    }
    const tid = String(targetTankId);
    if (!scope.allowedTankIds || !scope.allowedTankIds.includes(tid)) {
      throw httpError(403, `Site/Tank isolation denied: your account is locked to your assigned fuel tank and cannot ${actionLabel} on another site's tank.`);
    }
    return scope;
  }
  
  /**
   * Ensure the specified project/site is within the user's assigned scope.
   */
  async function assertProjectInScope(user, targetProjectId, actionLabel = 'access this site') {
    const scope = (await getFuelScope(user));
    if (!scope.scoped) return scope;
    if (scope.unassigned) {
      throw httpError(403, `No fuel site assigned to your account. Contact an Administrator before attempting to ${actionLabel}.`);
    }
    if (targetProjectId != null && scope.projectId != null && Number(targetProjectId) !== Number(scope.projectId)) {
      throw httpError(403, `Site isolation denied: your account is restricted to your assigned site and cannot ${actionLabel} for another site.`);
    }
    return scope;
  }
  
  /**
   * Ensure a fuel_issues row belongs to the user's assigned tank/site.
   */
  async function assertIssueInScope(user, issue, actionLabel = 'access this fuel issue') {
    const scope = (await getFuelScope(user));
    if (!scope.scoped) return scope;
    if (scope.unassigned) {
      throw httpError(403, `No fuel site or tank assigned to your account. Contact an Administrator.`);
    }
    if (!issue) return scope;
  
    const issueTankId = issue.source_tank_id || issue.bulk_tank_id || null;
    const issueProjId = issue.target_project_id || issue.project_id || issue.source_project_id || null;
  
    // If user is locked to specific tank(s), check tank match first; fall back to project match only if issue has no tank
    if (scope.allowedTankIds && scope.allowedTankIds.length > 0) {
      if (issueTankId && scope.allowedTankIds.includes(String(issueTankId))) return scope;
      if (!issueTankId && scope.projectId != null && issueProjId != null && Number(issueProjId) === Number(scope.projectId)) {
        return scope;
      }
      throw httpError(403, `Site/Tank isolation denied: you cannot ${actionLabel} from another site or tank.`);
    }
  
    if (scope.projectId != null && issueProjId != null && Number(issueProjId) !== Number(scope.projectId)) {
      throw httpError(403, `Site isolation denied: you cannot ${actionLabel} from another site.`);
    }
    return scope;
  }
  
  /**
   * Ensure a fuel_requests row belongs to the user's assigned tank/site.
   */
  async function assertRequestInScope(user, fr, actionLabel = 'access this fuel request') {
    const scope = (await getFuelScope(user));
    if (!scope.scoped) return scope;
    if (scope.unassigned) {
      throw httpError(403, `No fuel site or tank assigned to your account. Contact an Administrator.`);
    }
    if (!fr) return scope;
  
    if (fr.target_tank_id && scope.allowedTankIds && scope.allowedTankIds.length > 0) {
      if (!scope.allowedTankIds.includes(String(fr.target_tank_id))) {
        throw httpError(403, `Site/Tank isolation denied: you cannot ${actionLabel} for another site's tank.`);
      }
      return scope;
    }
  
    if (fr.project_id != null && scope.projectId != null && Number(fr.project_id) !== Number(scope.projectId)) {
      throw httpError(403, `Site isolation denied: you cannot ${actionLabel} for another site.`);
    }
    return scope;
  }
  
  /**
   * Check whether a user's section clearance meets the required level for a fuel section/sub-part.
   *
   * Rules:
   *   1. Admin always passes.
   *   2. Expired temporary access fails (via permissions.effectiveLevel -> 'none').
   *   3. Explicit personal override on `section` (in user_permissions) ALWAYS takes precedence.
   *   4. For top-level 'fuel': effectiveLevel(user, 'fuel') must meet `level`.
   *      If a list of alternative sections is given (e.g. ['fuel', 'fuel_tanks']), passing ANY is sufficient
   *      UNLESS the primary requested section was explicitly overridden to 'none' for this user.
   *   5. For a sub-part (e.g. 'fuel_prices', 'fuel_reports', 'fuel_alerts', 'fuel_tanks', 'fuel_transport', 'fuel_readings'):
   *      - If user_permissions has an explicit row for that sub-part -> use it strictly.
   *      - Else if any of the user's roles has a row in role_permissions for that sub-part -> use highest level strictly.
   *      - Else (e.g., custom role created in tests with only `fuel = full` and no sub-part row) -> fall back to `effectiveLevel(user, 'fuel')`.
   */
  return { getFuelScope, maskTankForUser, assertTankInScope, assertProjectInScope, assertIssueInScope, assertRequestInScope };
}

function vehicleOperations({ get, all }) {
  function squashCode(s) {
    return String(s || '').trim().toUpperCase().replace(/[-\s/().]/g, '');
  }
  
  async function resolveVehicle(codeOrId) {
    if (!codeOrId && codeOrId !== 0) return null;
    const raw = String(codeOrId).trim();
    if (/^\d+$/.test(raw)) {
      const byId = (await get('SELECT * FROM assets WHERE id = ?', Number(raw)));
      if (byId) return byId;
    }
    const exact = (await get(
      'SELECT * FROM assets WHERE UPPER(code) = UPPER(?) OR UPPER(ec_code) = UPPER(?) OR UPPER(registration) = UPPER(?) LIMIT 1',
      raw, raw, raw
    ));
    if (exact) return exact;
  
    const target = squashCode(raw);
    if (!target) return null;
    const candidates = (await all('SELECT * FROM assets WHERE status != ?', 'DISPOSED'));
    return candidates.find(
      (a) => squashCode(a.code) === target || squashCode(a.ec_code) === target || squashCode(a.registration) === target
    ) || null;
  }
  function inferMeterType(asset, rateCard) {
    if (rateCard && rateCard.fuel_cons_basis === 'km') return 'KM';
    if (rateCard && rateCard.fuel_cons_basis === 'hr') return 'HOURS';
    if (rateCard && rateCard.rate_basis === 'KM') return 'KM';
    const cat = String((asset && (asset.category || asset.type || asset.category_name)) || '').toUpperCase();
    const code = String((asset && (asset.code || asset.ec_code)) || '').toUpperCase();
    // Exclude hour-metered machinery/trucks before road-vehicle match
    if (/EXCAVATOR|LOADER|BACKHOE|GRADER|ROLLER|CRANE|FORKLIFT|GENERATOR|MIXER|BOWSER|BOOM|PUMP\s*TRUCK|TRACTOR/.test(cat)) {
      return 'HOURS';
    }
    if (
      /DUMP|TIPPER|DOUBLE\s*CAB|SINGLE\s*CAB|CREW\s*CAB|PICKUP|LORRY\s*TRAILER|TRAILER|VAN|PRIME\s*MOVER|\bBED\b|BICYCLE|BIKE|BOLERO/.test(cat) ||
      /^(DT|DC|SC|HCC|BD|MB|VN|LT|TR|PM)-/.test(code)
    ) {
      return 'KM';
    }
    return 'HOURS';
  }
  
  function toDisplayRate(storageRate, basis) {
    if (storageRate == null || !Number.isFinite(storageRate) || storageRate <= 0) return null;
    return basis === 'km' ? 1 / storageRate : storageRate;
  }
  
  function fromDisplayRate(displayRate, basis) {
    const n = Number(displayRate);
    if (!Number.isFinite(n) || n <= 0) return null;
    return basis === 'km' ? 1 / n : n;
  }
  
  function classifyConsumption(actualStorageRate, econ, typ, heavy) {
    if (typ == null && heavy == null && econ == null) return 'NO_BAND';
    if (actualStorageRate == null || actualStorageRate <= 0) return 'NO_METER';
    if (heavy != null && actualStorageRate > heavy) return 'OVER';
    if (typ != null && actualStorageRate > typ) return 'HEAVY';
    if (econ != null && actualStorageRate < econ) return 'BELOW_ECON';
    return 'NORMAL';
  }
  
  // ---------------------------------------------------------------------------
  // 1. Live Meter Guard
  // ---------------------------------------------------------------------------
  async function checkMeterReading({
    assetCode, asset_code,
    assetId, asset_id,
    vehicleCode, vehicle_code,
    meterReading, meter_reading, meter, reading,
    issueDate, issue_date, date,
  } = {}) {
    const asset = (await resolveVehicle(assetCode || asset_code || assetId || asset_id || vehicleCode || vehicle_code));
    if (!asset) {
      return {
        found: false,
        ok: true,
        warning: 'Vehicle not in master register (will record as unlinked ref)',
        asset: null,
        previous: null,
        band: null,
        consumptionBand: null,
      };
    }
  
    const rateCard = (await get('SELECT * FROM fleet_rental_rates WHERE asset_id = ? LIMIT 1', asset.id));
    const meterType = inferMeterType(asset, rateCard);
    const rawDate = issueDate || issue_date || date;
    const targetDate = rawDate ? String(rawDate).slice(0, 19).replace('T', ' ') : '9999-12-31 23:59:59';
  
    // Most recent fuel-issue reading on or before targetDate
    const prevIssue = (await get(`
      SELECT meter_reading AS value, meter_reading AS reading, issue_date AS reading_date, issue_date AS date, 'FUEL_ISSUE' AS source
        FROM fuel_issues
       WHERE asset_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE AND meter_reading > 0 AND issue_date <= ?
       ORDER BY substr(CAST(issue_date AS TEXT), 1, 10) DESC, issue_date DESC, meter_reading DESC
       LIMIT 1
    `, asset.id, targetDate));
  
    const prevLog = (await get(`
      SELECT reading AS value, reading AS reading, reading_date, reading_date AS date, COALESCE(source, 'MANUAL') AS source
        FROM meter_readings
       WHERE asset_id = ? AND reading > 0 AND substr(CAST(reading_date AS TEXT), 1, 10) <= ?
       ORDER BY substr(CAST(reading_date AS TEXT), 1, 10) DESC, id DESC
       LIMIT 1
    `, asset.id, targetDate.slice(0, 10)));
  
    const previous = (() => {
      if (!prevIssue) return prevLog || null;
      if (!prevLog) return prevIssue;
      const issueDay = String(prevIssue.reading_date || prevIssue.date || '').slice(0, 10);
      const logDay = String(prevLog.reading_date || prevLog.date || '').slice(0, 10);
      if (issueDay !== logDay) return logDay > issueDay ? prevLog : prevIssue;
      return Number(prevLog.value || 0) >= Number(prevIssue.value || 0) ? prevLog : prevIssue;
    })();
    const rawReading = meterReading !== undefined ? meterReading : (meter_reading !== undefined ? meter_reading : (meter !== undefined ? meter : reading));
    const val = rawReading != null && rawReading !== '' ? Number(rawReading) : null;
  
    const basis = (rateCard && rateCard.fuel_cons_basis) || (meterType === 'KM' ? 'km' : 'hr');
    const displayUnit = basis === 'km' ? 'km/L' : 'L/hr';
    const econDisp = rateCard && toDisplayRate(rateCard.fuel_cons_econ, basis) != null ? Math.round(toDisplayRate(rateCard.fuel_cons_econ, basis) * 100) / 100 : null;
    const typDisp = rateCard && toDisplayRate(rateCard.fuel_cons_typ, basis) != null ? Math.round(toDisplayRate(rateCard.fuel_cons_typ, basis) * 100) / 100 : null;
    const heavyDisp = rateCard && toDisplayRate(rateCard.fuel_cons_heavy, basis) != null ? Math.round(toDisplayRate(rateCard.fuel_cons_heavy, basis) * 100) / 100 : null;
  
    const band = rateCard ? {
      econ: econDisp,
      typ: typDisp,
      heavy: heavyDisp,
      rawEcon: rateCard.fuel_cons_econ,
      rawTyp: rateCard.fuel_cons_typ,
      rawHeavy: rateCard.fuel_cons_heavy,
      basis,
      unit: displayUnit,
      displayUnit,
      econDisplay: econDisp,
      typDisplay: typDisp,
      heavyDisplay: heavyDisp,
    } : null;
  
    const assetIdentity = resolveVehicleIdentity(asset);
    const assetOut = {
      id: asset.id,
      code: asset.code || asset.ec_code,
      ec_code: assetIdentity.ec_code,
      registration: assetIdentity.registration || asset.registration,
      display: assetIdentity.display,
      category: asset.category,
      meter_type: meterType,
    };
  
    if (val == null || isNaN(val) || val <= 0) {
      return {
        found: true,
        ok: true,
        asset: assetOut,
        previous,
        band,
        consumptionBand: band,
        delta: null,
        warning: null,
      };
    }
  
    let ok = true;
    let warning = null;
    let delta = null;
  
    if (previous && previous.value > 0) {
      delta = Math.round((val - Number(previous.value)) * 10) / 10;
      if (val < Number(previous.value)) {
        ok = false;
        warning = `Reading ${val.toLocaleString()} is below last recorded reading ${Number(previous.value).toLocaleString()} (${String(previous.reading_date).slice(0, 10)}). Readings cannot go backwards unless meter was replaced.`;
      } else {
        const maxJump = meterType === 'KM' ? 5000 : 500;
        if (delta > maxJump) {
          warning = `Large meter jump detected (+${delta.toLocaleString()} ${meterType === 'KM' ? 'km' : 'hrs'} since ${String(previous.reading_date).slice(0, 10)}). Please verify digits.`;
        }
      }
    }
  
    return {
      found: true,
      ok,
      warning,
      delta,
      asset: assetOut,
      previous,
      band,
      consumptionBand: band,
    };
  }
  
  // ---------------------------------------------------------------------------
  // 2. Fuel Issue Corrections / Adjustments Workflow
  // ---------------------------------------------------------------------------
  return { resolveVehicle, checkMeterReading, squashCode, inferMeterType, toDisplayRate };
}

function transferOperations(repo, fuelScope, fuelStock, v2Engine) {
  const { get, all, run, tx } = repo;
  const audit = { record: repo.audit };

  function round1(n) {
    return Math.round(Number(n) * 10) / 10;
  }
  
  function canApproveTransfer(actor) {
    if (!actor) return false;
    if (Array.isArray(actor.roles) && actor.roles.includes('admin')) return true;
    return hasCap(actor, 'fuel.approve_request', 'fuel.approve', 'fuel.transfer', 'fuel.tanks.manage');
  }
  
  async function isTransportActor(actor) {
    if (!actor) return false;
    if (Array.isArray(actor.roles) && actor.roles.includes('admin')) return true;
    const scope = (await fuelScope.getFuelScope(actor));
    if (scope.scoped) return false;
    return hasCap(actor, 'fuel.approve_request', 'fuel.approve', 'fuel.approve_site_request', 'fuel.all_sites');
  }
  
  function hydrateTransferRow(row, hideStock = false) {
    if (!row) return null;
    const bowserId = row.bowser_asset_id || row.bowser_code || row.bowser_master_code
      ? resolveVehicleIdentity({
          code: row.bowser_master_code || row.bowser_code,
          ec_code: row.bowser_ec_code,
          registration: row.bowser_registration,
        })
      : null;
    const reqDateRaw = row.requested_date != null ? String(row.requested_date).slice(0, 10) : String(row.requested_at || '').slice(0, 10);
    return {
      ...row,
      requested_date: /^\d{4}-\d{2}-\d{2}$/.test(reqDateRaw) ? reqDateRaw : null,
      has_request_doc: Boolean(row.request_doc_path),
      bowser_ec_code: bowserId ? bowserId.ec_code : null,
      bowser_registration: bowserId ? bowserId.registration : null,
      bowser_display: bowserId ? bowserId.display : null,
      source_tank_current_litres: hideStock ? null : row.source_tank_current_litres,
      dest_tank_current_litres: hideStock ? null : row.dest_tank_current_litres,
      hide_stock: !!hideStock,
    };
  }
  
  const TRANSFER_BASE_SELECT = `
    SELECT ftt.*,
           st.code AS source_tank_code,
           st.name AS source_tank_name,
           st.tank_type AS source_tank_type,
           st.current_litres AS source_tank_current_litres,
           dt.code AS dest_tank_code,
           dt.name AS dest_tank_name,
           dt.tank_type AS dest_tank_type,
           dt.current_litres AS dest_tank_current_litres,
           COALESCE(sp.name, 'Central') AS source_project_name,
           COALESCE(sp.code, '') AS source_project_code,
           COALESCE(dp.name, 'Central') AS dest_project_name,
           COALESCE(dp.code, '') AS dest_project_code,
           ba.code AS bowser_master_code,
           ba.ec_code AS bowser_ec_code,
           ba.registration AS bowser_registration,
           COALESCE(u1.full_name, u1.username) AS requester_name,
           COALESCE(u2.full_name, u2.username) AS approver_name,
           COALESCE(u3.full_name, u3.username) AS dispatcher_name,
           COALESCE(u4.full_name, u4.username) AS receiver_name
      FROM fuel_tank_transfers ftt
      LEFT JOIN fuel_tanks st ON st.id = ftt.source_tank_id
      LEFT JOIN fuel_tanks dt ON dt.id = ftt.dest_tank_id
      LEFT JOIN projects sp ON sp.id = COALESCE(ftt.source_project_id, st.project_id)
      LEFT JOIN projects dp ON dp.id = COALESCE(ftt.dest_project_id, dt.project_id)
      LEFT JOIN assets ba ON ba.id = ftt.bowser_asset_id
      LEFT JOIN users u1 ON u1.id = ftt.requested_by
      LEFT JOIN users u2 ON u2.id = ftt.approved_by
      LEFT JOIN users u3 ON u3.id = ftt.dispatched_by
      LEFT JOIN users u4 ON u4.id = ftt.received_by
  `;
  
  async function getTransferById(id, actor = null) {
    const scope = actor ? (await fuelScope.getFuelScope(actor)) : { hideStock: false };
    const row = (await get(`${TRANSFER_BASE_SELECT} WHERE ftt.id = ?`, String(id)));
    return hydrateTransferRow(row, !!scope.hideStock);
  }
  
  async function listTransfers({
    status = 'ALL',
    sourceTankId = null,
    destTankId = null,
    tankId = null,
    projectId = null,
    allowedTankIds = null,
    scopedProjectId = null,
    search = null,
    limit = 150,
    hideStock = false,
  } = {}) {
    const conds = [];
    const params = [];
  
    if (Array.isArray(allowedTankIds)) {
      if (allowedTankIds.length > 0 && scopedProjectId != null) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`(ftt.source_tank_id IN (${marks}) OR ftt.dest_tank_id IN (${marks}) OR ftt.source_project_id = ? OR ftt.dest_project_id = ?)`);
        params.push(...allowedTankIds, ...allowedTankIds, Number(scopedProjectId), Number(scopedProjectId));
      } else if (allowedTankIds.length > 0) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`(ftt.source_tank_id IN (${marks}) OR ftt.dest_tank_id IN (${marks}))`);
        params.push(...allowedTankIds, ...allowedTankIds);
      } else if (scopedProjectId != null) {
        conds.push('(ftt.source_project_id = ? OR ftt.dest_project_id = ?)');
        params.push(Number(scopedProjectId), Number(scopedProjectId));
      } else {
        conds.push('1 = 0');
      }
    } else if (scopedProjectId != null) {
      conds.push('(ftt.source_project_id = ? OR ftt.dest_project_id = ?)');
      params.push(Number(scopedProjectId), Number(scopedProjectId));
    }
  
    if (status && status !== 'ALL') {
      const up = String(status).toUpperCase();
      if (up === 'OPEN') {
        conds.push("ftt.status IN ('PENDING', 'APPROVED', 'IN_TRANSIT')");
      } else {
        conds.push('UPPER(ftt.status) = ?');
        params.push(up);
      }
    }
  
    if (sourceTankId && sourceTankId !== 'ALL') {
      conds.push('ftt.source_tank_id = ?');
      params.push(String(sourceTankId));
    }
    if (destTankId && destTankId !== 'ALL') {
      conds.push('ftt.dest_tank_id = ?');
      params.push(String(destTankId));
    }
    if (tankId && tankId !== 'ALL') {
      conds.push('(ftt.source_tank_id = ? OR ftt.dest_tank_id = ?)');
      params.push(String(tankId), String(tankId));
    }
    if (projectId && projectId !== 'ALL') {
      conds.push('(ftt.source_project_id = ? OR ftt.dest_project_id = ?)');
      params.push(Number(projectId), Number(projectId));
    }
    if (search) {
      const q = `%${String(search).trim()}%`;
      conds.push(`(
        UPPER(ftt.transfer_no) LIKE UPPER(?)
        OR UPPER(COALESCE(st.name, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(dt.name, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(ftt.bowser_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(ba.ec_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(ba.registration, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(ftt.driver_name, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(ftt.seal_no, '')) LIKE UPPER(?)
      )`);
      params.push(q, q, q, q, q, q, q, q);
    }
  
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const lim = Math.min(500, Math.max(1, Number(limit) || 150));
  
    const rows = (await all(`
      ${TRANSFER_BASE_SELECT}
      ${where}
      ORDER BY CASE ftt.status
                 WHEN 'IN_TRANSIT' THEN 0
                 WHEN 'PENDING' THEN 1
                 WHEN 'APPROVED' THEN 2
                 WHEN 'RECEIVED' THEN 3
                 ELSE 4
               END,
               ftt.requested_at DESC
      LIMIT ?
    `, ...params, lim));
  
    return rows.map((r) => hydrateTransferRow(r, !!hideStock));
  }
  
  async function resolveBowserInput(bowserAssetId, bowserCode) {
    if (!bowserAssetId && !bowserCode) return { assetId: null, code: null };
    const resolved = (await v2Engine.resolveVehicle(bowserAssetId || bowserCode));
    if (resolved) {
      return {
        assetId: resolved.id,
        code: resolved.ec_code || resolved.code || resolved.registration,
      };
    }
    const clean = String(bowserCode || '').trim().toUpperCase();
    return { assetId: null, code: clean || null };
  }
  
  async function createTransferRequest(payload = {}, actor = null) {
    const actorId = actor && actor.id ? Number(actor.id) : 1;
    const scope = actor ? (await fuelScope.getFuelScope(actor)) : { scoped: false, unassigned: false };
  
    const sourceTankId = String(payload.sourceTankId || payload.fromTankId || '').trim();
    const destTankId = String(payload.destTankId || payload.toTankId || payload.targetTankId || '').trim();
    if (!sourceTankId || !destTankId) {
      throw httpError(400, 'Both Source Tank and Destination Tank must be selected');
    }
    if (sourceTankId === destTankId) {
      throw httpError(400, 'Source tank and destination tank must be different');
    }
  
    const reqLitres = Number(payload.requestedLitres ?? payload.litres);
    if (!Number.isFinite(reqLitres) || reqLitres <= 0) {
      throw httpError(400, 'Requested litres must be greater than 0');
    }
  
    const srcTank = (await get('SELECT * FROM fuel_tanks WHERE id = ? AND active = TRUE', sourceTankId));
    if (!srcTank) throw httpError(404, `Source tank not found or inactive: ${sourceTankId}`);
    const dstTank = (await get('SELECT * FROM fuel_tanks WHERE id = ? AND active = TRUE', destTankId));
    if (!dstTank) throw httpError(404, `Destination tank not found or inactive: ${destTankId}`);
  
    const isDirectOperator = Boolean(
      (actor && Array.isArray(actor.roles) && actor.roles.includes('admin'))
      || hasCap(actor, 'fuel.transfer')
    );
    if (scope.scoped) {
      if (scope.unassigned) {
        throw httpError(403, 'No fuel site or tank assigned to your account. Contact an Administrator before raising tank transfers.');
      }
      if (isDirectOperator) {
        // Direct transfer operator (e.g. Pump Operator): can dispatch from their assigned source tank to ANY active site tank
        (await fuelScope.assertTankInScope(actor, sourceTankId, 'transfer bulk fuel from this source tank'));
      } else {
        (await fuelScope.assertTankInScope(actor, destTankId, 'request bulk fuel into this tank'));
      }
    }
  
    const transportActor = (await isTransportActor(actor));
    const requestedChannel = isDirectOperator ? 'PUMP_DIRECT' : (transportActor ? 'TRANSPORT' : 'SITE');
    const canAutoApprove = isDirectOperator || (!scope.scoped && canApproveTransfer(actor));
    const requireApproval = !canAutoApprove || Boolean(payload.requireApproval);
    const status = requireApproval ? 'PENDING' : 'APPROVED';
    const roundedReq = round1(reqLitres);
    const approvedLitres = status === 'APPROVED' ? roundedReq : null;
    const fuelType = String(payload.fuelType || dstTank.fuel_type || srcTank.fuel_type || 'AUTO_DIESEL').toUpperCase();
    const bowser = (await resolveBowserInput(payload.bowserAssetId || payload.bowser_asset_id, payload.bowserCode || payload.bowser_code));
  
    const id = `ftr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const todaySl = slstToday();
    const transferNo = await generateUniqueDocNo(
      async (candidate) => Boolean(await get('SELECT 1 FROM fuel_tank_transfers WHERE transfer_no = ? LIMIT 1', candidate)),
      { prefix: 'FTR', year: Number(todaySl.slice(0, 4)), digits: 6 },
    );
    const requestedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(payload.requestedDate || payload.requested_date || ''))
      ? String(payload.requestedDate || payload.requested_date).slice(0, 10)
      : todaySl;
    const mrnNo = payload.mrnNo || payload.mrn_no ? String(payload.mrnNo || payload.mrn_no).trim() : null;
    const requestDocName = payload.requestDocName ? String(payload.requestDocName).trim() : null;
    const requestDocMime = payload.requestDocMime ? String(payload.requestDocMime).trim() : null;
    const requestDocPath = payload.requestDocPath ? String(payload.requestDocPath).trim() : null;
  
    (await run(`
      INSERT INTO fuel_tank_transfers (
        id, transfer_no, mrn_no, source_tank_id, dest_tank_id, source_project_id, dest_project_id,
        fuel_type, requested_litres, approved_litres, bowser_asset_id, bowser_code, driver_name,
        requested_channel, status, reason, requested_by, requested_date, requested_at,
        request_doc_name, request_doc_mime, request_doc_path,
        approved_by, approved_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP),
        ?, ?, ?,
        ?, CASE WHEN ? = 'APPROVED' THEN CURRENT_TIMESTAMP ELSE NULL END, CURRENT_TIMESTAMP
      )
    `,
      id, transferNo, mrnNo, srcTank.id, dstTank.id, srcTank.project_id || null, dstTank.project_id || null,
      fuelType, roundedReq, approvedLitres, bowser.assetId, bowser.code,
      payload.driverName ? String(payload.driverName).trim() : null,
      requestedChannel, status,
      payload.reason ? String(payload.reason).trim() : null,
      actorId,
      requestedDate,
      payload.requestedDate ? new Date(requestedDate).toISOString() : null,
      requestDocName, requestDocMime, requestDocPath,
      status === 'APPROVED' ? actorId : null,
      status
    ));
  
    try {
      (await audit.record({
        userId: actorId,
        entity: 'fuel_tank_transfer',
        entityId: null,
        action: 'fuel.tank_transfer.created',
        after: {
          transferNo,
          sourceTankId: srcTank.id,
          destTankId: dstTank.id,
          requestedLitres: roundedReq,
          requestedChannel,
          status,
        },
      }));
    } catch (_) {}
  
    return (await getTransferById(id, actor));
  }
  
  async function reviewTransferRequest(id, payload = {}, actor = null) {
    const actorId = actor && actor.id ? Number(actor.id) : 1;
    if (!canApproveTransfer(actor)) {
      throw httpError(403, 'You do not have permission to approve or reject tank transfer requests.');
    }

    const isApprove = String(payload.action || '').toUpperCase().startsWith('APPROV');
    let auditPayload = null;

    await tx(async (txRepo) => {
      const q = txRepo || repo;
      const tr = await q.get('SELECT * FROM fuel_tank_transfers WHERE id = ? FOR UPDATE', String(id));
      if (!tr) throw httpError(404, `Tank transfer request not found: ${id}`);

      if (tr.status === 'IN_TRANSIT' || tr.status === 'RECEIVED') {
        throw httpError(409, `Cannot review transfer ${tr.transfer_no} once it is ${tr.status}.`);
      }
      if (tr.status === 'CANCELLED') {
        throw httpError(409, `Transfer ${tr.transfer_no} is cancelled.`);
      }

      if (!isApprove) {
        const reason = String(payload.rejectionReason ?? payload.reviewNote ?? payload.review_note ?? '').trim();
        if (reason.length < 3) {
          throw httpError(400, 'A rejection reason (at least 3 characters) is required');
        }
        await q.run(`
          UPDATE fuel_tank_transfers
             SET status = 'REJECTED',
                 approved_by = ?,
                 approved_at = CURRENT_TIMESTAMP,
                 rejection_reason = ?,
                 review_note = ?,
                 updated_at = CURRENT_TIMESTAMP
           WHERE id = ?
        `, actorId, reason, reason, tr.id);
        auditPayload = { action: 'fuel.tank_transfer.rejected', reason };
        return;
      }

      if (tr.status !== 'PENDING' && tr.status !== 'APPROVED') {
        throw httpError(409, `Cannot approve transfer in status '${tr.status}'`);
      }

      const rawApp = payload.approvedLitres ?? payload.approved_litres;
      let approvedLitres = tr.approved_litres || tr.requested_litres;
      if (rawApp !== undefined && rawApp !== null && rawApp !== '') {
        const n = Number(rawApp);
        if (!Number.isFinite(n) || n <= 0) {
          throw httpError(400, 'Approved litres must be greater than 0');
        }
        approvedLitres = round1(n);
      }

      let sourceTankId = tr.source_tank_id;
      let sourceProjectId = tr.source_project_id;
      if (payload.sourceTankId && String(payload.sourceTankId) !== String(tr.source_tank_id)) {
        if (String(payload.sourceTankId) === String(tr.dest_tank_id)) {
          throw httpError(400, 'Source tank and destination tank must be different');
        }
        const newSrc = await q.get('SELECT * FROM fuel_tanks WHERE id = ? AND active = TRUE', String(payload.sourceTankId));
        if (!newSrc) throw httpError(404, `Selected source tank not found or inactive: ${payload.sourceTankId}`);
        sourceTankId = newSrc.id;
        sourceProjectId = newSrc.project_id || null;
      }

      const bowser = (payload.bowserAssetId !== undefined || payload.bowser_asset_id !== undefined || payload.bowserCode !== undefined || payload.bowser_code !== undefined)
        ? (await resolveBowserInput(payload.bowserAssetId ?? payload.bowser_asset_id, payload.bowserCode ?? payload.bowser_code))
        : { assetId: tr.bowser_asset_id, code: tr.bowser_code };
      const driverName = payload.driverName !== undefined
        ? (String(payload.driverName || '').trim() || null)
        : tr.driver_name;
      const reviewNote = payload.reviewNote !== undefined || payload.review_note !== undefined
        ? (String(payload.reviewNote ?? payload.review_note ?? '').trim() || null)
        : tr.review_note;

      await q.run(`
        UPDATE fuel_tank_transfers
           SET status = 'APPROVED',
               source_tank_id = ?,
               source_project_id = ?,
               approved_litres = ?,
               bowser_asset_id = ?,
               bowser_code = ?,
               driver_name = ?,
               review_note = ?,
               approved_by = ?,
               approved_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `, sourceTankId, sourceProjectId, approvedLitres, bowser.assetId, bowser.code, driverName, reviewNote, actorId, tr.id);

      auditPayload = {
        action: 'fuel.tank_transfer.approved',
        after: { approvedLitres, sourceTankId, bowserCode: bowser.code, driverName, reviewNote },
      };
    });

    if (auditPayload) {
      try {
        await audit.record({ userId: actorId, entity: 'fuel_tank_transfer', entityId: null, ...auditPayload });
      } catch (_) {}
    }

    return (await getTransferById(id, actor));
  }
  
  async function dispatchTransfer(id, payload = {}, actor = null) {
    const actorId = actor && actor.id ? Number(actor.id) : 1;
    const isAdmin = Boolean(actor && Array.isArray(actor.roles) && actor.roles.includes('admin'));
    if (!isAdmin && !hasCap(actor, 'fuel.issue', 'fuel.transfer', 'fuel.tanks.refill')) {
      throw httpError(403, 'You do not have permission to dispatch bulk tank transfers.');
    }
  
    const tr = (await get('SELECT * FROM fuel_tank_transfers WHERE id = ?', String(id)));
    if (!tr) throw httpError(404, `Tank transfer request not found: ${id}`);
  
    if (tr.status === 'PENDING') {
      throw httpError(409, `Transfer ${tr.transfer_no} is still awaiting Transport Section approval before dispatch.`);
    }
    if (tr.status !== 'APPROVED') {
      throw httpError(409, `Transfer ${tr.transfer_no} cannot be dispatched in status '${tr.status}'.`);
    }
  
    const scope = actor ? (await fuelScope.getFuelScope(actor)) : { scoped: false };
    if (scope.scoped) {
      (await fuelScope.assertTankInScope(actor, tr.source_tank_id, 'dispatch bulk fuel from this tank'));
    }
  
    const rawDisp = payload.dispatchedLitres ?? payload.dispatched_litres ?? payload.litres;
    const qty = round1(rawDisp != null && rawDisp !== '' ? Number(rawDisp) : (tr.approved_litres || tr.requested_litres));
    if (!Number.isFinite(qty) || qty <= 0) {
      throw httpError(400, 'Dispatched litres must be greater than 0');
    }
  
    const bowser = (payload.bowserAssetId !== undefined || payload.bowser_asset_id !== undefined || payload.bowserCode !== undefined || payload.bowser_code !== undefined)
      ? (await resolveBowserInput(payload.bowserAssetId ?? payload.bowser_asset_id, payload.bowserCode ?? payload.bowser_code))
      : { assetId: tr.bowser_asset_id, code: tr.bowser_code };
    const driverName = payload.driverName !== undefined
      ? (String(payload.driverName || '').trim() || null)
      : tr.driver_name;
    const sealNo = String(payload.sealNo ?? payload.seal_no ?? '').trim() || null;
    const dispatchNote = String(payload.dispatchNote ?? payload.dispatch_note ?? payload.note ?? '').trim() || null;
  
    await tx(async (txRepo) => {
      const q = txRepo || repo;
      const cur = await q.get('SELECT * FROM fuel_tank_transfers WHERE id = ? FOR UPDATE', tr.id);
      if (!cur || cur.status !== 'APPROVED') {
        throw httpError(409, `Transfer ${tr.transfer_no} was already processed.`);
      }
      // Lock involved tanks in deterministic ascending id order to prevent deadlocks
      await fuelStock.lockTanksOrdered([cur.source_tank_id, cur.dest_tank_id], q);
      await fuelStock.deductStock(cur.source_tank_id, qty, { txRepo: q });
      await q.run(`
        UPDATE fuel_tank_transfers
           SET status = 'IN_TRANSIT',
               dispatched_litres = ?,
               bowser_asset_id = ?,
               bowser_code = ?,
               driver_name = ?,
               seal_no = ?,
               dispatch_note = ?,
               dispatched_by = ?,
               dispatched_at = COALESCE(?, CURRENT_TIMESTAMP),
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `,
        qty, bowser.assetId, bowser.code, driverName, sealNo, dispatchNote,
        actorId,
        payload.dispatchDate ? String(payload.dispatchDate).slice(0, 19).replace('T', ' ') : null,
        tr.id
      );
    });
  
    try {
      (await audit.record({
        userId: actorId,
        entity: 'fuel_tank_transfer',
        entityId: null,
        action: 'fuel.tank_transfer.dispatched',
        after: { transferNo: tr.transfer_no, sourceTankId: tr.source_tank_id, dispatchedLitres: qty, sealNo, bowserCode: bowser.code },
      }));
    } catch (_) {}
  
    return (await getTransferById(tr.id, actor));
  }
  
  async function receiveTransfer(id, payload = {}, actor = null) {
    const actorId = actor && actor.id ? Number(actor.id) : 1;
    const isAdmin = Boolean(actor && Array.isArray(actor.roles) && actor.roles.includes('admin'));
    if (!isAdmin && !hasCap(actor, 'fuel.tanks.refill', 'fuel.issue', 'fuel.transfer')) {
      throw httpError(403, 'You do not have permission to receive bulk tank transfers.');
    }
  
    const tr = (await get('SELECT * FROM fuel_tank_transfers WHERE id = ?', String(id)));
    if (!tr) throw httpError(404, `Tank transfer request not found: ${id}`);
  
    if (tr.status !== 'IN_TRANSIT') {
      throw httpError(409, `Transfer ${tr.transfer_no} must be IN_TRANSIT to confirm receipt (current status: '${tr.status}').`);
    }
  
    const scope = actor ? (await fuelScope.getFuelScope(actor)) : { scoped: false };
    const isDirectOp = isAdmin || hasCap(actor, 'fuel.transfer');
    if (scope.scoped) {
      const allowed = new Set((scope.allowedTankIds || []).map(String));
      const ownsDest = allowed.has(String(tr.dest_tank_id));
      const ownsSource = isDirectOp && (allowed.has(String(tr.source_tank_id)) || Number(tr.requested_by) === actorId || Number(tr.dispatched_by) === actorId);
      if (!ownsDest && !ownsSource) {
        (await fuelScope.assertTankInScope(actor, tr.dest_tank_id, 'receive bulk fuel into this tank'));
      }
    }
  
    const rawRec = payload.receivedLitres ?? payload.received_litres ?? payload.litres;
    const qty = round1(rawRec != null && rawRec !== '' ? Number(rawRec) : tr.dispatched_litres);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw httpError(400, 'Actual received litres must be greater than 0');
    }
  
    const varianceLitres = round1(qty - Number(tr.dispatched_litres || 0));
    const receiveSealNo = String(payload.receiveSealNo ?? payload.receive_seal_no ?? payload.sealNo ?? '').trim() || null;
    const receiveNote = String(payload.receiveNote ?? payload.receive_note ?? payload.note ?? '').trim() || null;
    const receivedDate = payload.receivedDate
      ? String(payload.receivedDate).trim().slice(0, 10)
      : slstToday();
  
    const srcTank = (await get('SELECT id, code, name FROM fuel_tanks WHERE id = ?', String(tr.source_tank_id)));
    const supplierLabel = `Internal Transfer — ${(srcTank && srcTank.name) || tr.source_tank_id}${srcTank && srcTank.code ? ` (${srcTank.code})` : ''}`;
    const noteParts = [
      tr.bowser_code ? `Bowser: ${tr.bowser_code}` : '',
      tr.seal_no ? `Dispatch Seal: ${tr.seal_no}` : '',
      receiveSealNo ? `Recv Seal: ${receiveSealNo}` : '',
      receiveNote || '',
    ].filter(Boolean).join(' · ');
  
    const deliveryId = `deliv-ftr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  
    await tx(async (txRepo) => {
      const q = txRepo || repo;
      const cur = await q.get('SELECT * FROM fuel_tank_transfers WHERE id = ? FOR UPDATE', tr.id);
      if (!cur || cur.status !== 'IN_TRANSIT') {
        throw httpError(409, `Transfer ${tr.transfer_no} was already received.`);
      }

      // Lock involved tanks in deterministic ascending id order to prevent deadlocks
      await fuelStock.lockTanksOrdered([cur.source_tank_id, cur.dest_tank_id], q);

      // Zero cost_cents prevents double-counting bulk purchase spend across sites
      await q.run(`
        INSERT INTO fuel_bulk_deliveries (
          id, tank_id, litres, fuel_type, supplier, invoice_number, cost_cents, delivery_date, status, received_by, note
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'DELIVERED', ?, ?)
      `, deliveryId, String(cur.dest_tank_id), qty, cur.fuel_type || 'AUTO_DIESEL',
         supplierLabel, cur.transfer_no, receivedDate, actorId, noteParts || 'Internal tank transfer');

      await fuelStock.restoreStock(cur.dest_tank_id, qty, { txRepo: q });

      await q.run(`
        UPDATE fuel_tank_transfers
           SET status = 'RECEIVED',
               received_litres = ?,
               variance_litres = ?,
               receive_seal_no = ?,
               receive_note = ?,
               delivery_id = ?,
               received_by = ?,
               received_at = COALESCE(?, CURRENT_TIMESTAMP),
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `,
        qty, varianceLitres, receiveSealNo, receiveNote, deliveryId, actorId,
        payload.receivedAt ? String(payload.receivedAt).slice(0, 19).replace('T', ' ') : null,
        tr.id
      );
    });
  
    try {
      (await audit.record({
        userId: actorId,
        entity: 'fuel_tank_transfer',
        entityId: null,
        action: 'fuel.tank_transfer.received',
        after: {
          transferNo: tr.transfer_no,
          destTankId: tr.dest_tank_id,
          dispatchedLitres: tr.dispatched_litres,
          receivedLitres: qty,
          varianceLitres,
          deliveryId,
        },
      }));
    } catch (_) {}
  
    return (await getTransferById(tr.id, actor));
  }
  
  async function cancelTransfer(id, payload = {}, actor = null) {
    const actorId = actor && actor.id ? Number(actor.id) : 1;
    const isAdmin = Boolean(actor && Array.isArray(actor.roles) && actor.roles.includes('admin'));
    const tr = (await get('SELECT * FROM fuel_tank_transfers WHERE id = ?', String(id)));
    if (!tr) throw httpError(404, `Tank transfer request not found: ${id}`);
  
    if (tr.status === 'RECEIVED') {
      throw httpError(409, 'Cannot cancel a tank transfer that has already been received');
    }
    if (tr.status === 'CANCELLED' || tr.status === 'REJECTED') {
      throw httpError(409, `Transfer ${tr.transfer_no} is already ${tr.status.toLowerCase()}`);
    }
  
    const scope = actor ? (await fuelScope.getFuelScope(actor)) : { scoped: false };
    if (scope.scoped) {
      const allowed = new Set((scope.allowedTankIds || []).map(String));
      if (!allowed.has(String(tr.source_tank_id)) && !allowed.has(String(tr.dest_tank_id))) {
        throw httpError(403, 'Site/Tank isolation denied: cannot cancel another site tank transfer.');
      }
    }
  
    if (tr.status === 'IN_TRANSIT') {
      if (!isAdmin && !hasCap(actor, 'fuel.void', 'fuel.approve_correction')) {
        throw httpError(403, 'Only an Administrator can cancel an IN_TRANSIT transfer and restore source tank stock.');
      }
    } else {
      const canCancelOpen = isAdmin
        || Number(tr.requested_by) === actorId
        || hasCap(actor, 'fuel.approve_request', 'fuel.approve_site_request', 'fuel.approve', 'fuel.transfer', 'fuel.transport.request', 'fuel.request');
      if (!canCancelOpen) {
        throw httpError(403, 'You do not have permission to cancel this transfer request.');
      }
    }
  
    const reason = String(payload.reason || '').trim() || 'Cancelled';
  
    await tx(async (txRepo) => {
      const q = txRepo || repo;
      const cur = await q.get('SELECT * FROM fuel_tank_transfers WHERE id = ? FOR UPDATE', tr.id);
      if (!cur || !['PENDING', 'APPROVED', 'IN_TRANSIT'].includes(cur.status)) {
        throw httpError(409, 'Transfer state changed concurrently');
      }
      if (cur.status === 'IN_TRANSIT' && Number(cur.dispatched_litres) > 0) {
        await fuelStock.lockTanksOrdered([cur.source_tank_id, cur.dest_tank_id], q);
        await fuelStock.restoreStock(cur.source_tank_id, Number(cur.dispatched_litres), { txRepo: q });
      }
      await q.run(`
        UPDATE fuel_tank_transfers
           SET status = 'CANCELLED',
               rejection_reason = ?,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `, reason, tr.id);
    });
  
    try {
      (await audit.record({
        userId: actorId,
        entity: 'fuel_tank_transfer',
        entityId: null,
        action: 'fuel.tank_transfer.cancelled',
        reason,
        after: { previousStatus: tr.status, restoredLitres: tr.status === 'IN_TRANSIT' ? tr.dispatched_litres : 0 },
      }));
    } catch (_) {}
  
    return {
      ...(await getTransferById(tr.id, actor)),
      restored_stock_litres: tr.status === 'IN_TRANSIT' ? Number(tr.dispatched_litres || 0) : 0,
    };
  }
  
  async function getTransferSummary({ allowedTankIds = null, scopedProjectId = null } = {}) {
    const conds = [];
    const params = [];
    if (Array.isArray(allowedTankIds)) {
      if (allowedTankIds.length > 0 && scopedProjectId != null) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`(source_tank_id IN (${marks}) OR dest_tank_id IN (${marks}) OR source_project_id = ? OR dest_project_id = ?)`);
        params.push(...allowedTankIds, ...allowedTankIds, Number(scopedProjectId), Number(scopedProjectId));
      } else if (allowedTankIds.length > 0) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`(source_tank_id IN (${marks}) OR dest_tank_id IN (${marks}))`);
        params.push(...allowedTankIds, ...allowedTankIds);
      } else if (scopedProjectId != null) {
        conds.push('(source_project_id = ? OR dest_project_id = ?)');
        params.push(Number(scopedProjectId), Number(scopedProjectId));
      } else {
        return { pending: 0, approved: 0, inTransit: 0, received: 0, openTotal: 0 };
      }
    } else if (scopedProjectId != null) {
      conds.push('(source_project_id = ? OR dest_project_id = ?)');
      params.push(Number(scopedProjectId), Number(scopedProjectId));
    }
  
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const row = (await get(`
      SELECT
        SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN status = 'IN_TRANSIT' THEN 1 ELSE 0 END) AS "inTransit",
        SUM(CASE WHEN status = 'RECEIVED' THEN 1 ELSE 0 END) AS received
      FROM fuel_tank_transfers
      ${where}
    `, ...params)) || {};
    const pending = Number(row.pending || 0);
    const approved = Number(row.approved || 0);
    const inTransit = Number(row.inTransit || 0);
    const received = Number(row.received || 0);
    return {
      pending,
      approved,
      inTransit,
      received,
      openTotal: pending + approved + inTransit,
    };
  }
  return { getTransferById, listTransfers, createTransferRequest, reviewTransferRequest, dispatchTransfer, receiveTransfer, cancelTransfer, getTransferSummary };
}

module.exports = {
  slstToday,
  slstTimestamp,
  priceOperations,
  stockOperations,
  scopeOperations,
  vehicleOperations,
  transferOperations,
};
