'use strict';

const { createHash } = require('node:crypto');
const { formatDateOnly } = require('../db/adapter');
const { hasCap } = require('./auth');
const { isAdmin } = require('./access_rules');
const { getUserAccess, rolesForUser } = require('../db/repos/authRepo');
const { resolveAsset } = require('../db/repos/assetsRepo');
const { refreshJobTotalsAsync, recalcVehicleMonthAsync } = require('./costing');
const approvalLimits = require('./approval_limits');

const fail = (status, message, data) => { throw Object.assign(new Error(message), { status, data }); };
const clean = (value) => value == null ? null : String(value).trim() || null;
const day = () => new Date().toISOString().slice(0, 10);
const marks = (values) => values.map(() => '?').join(', ');
const idOf = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;

async function storeScope(repo, user) {
  const assigned = await repo.all(`SELECT a.*, l.*, a.can_view, a.can_request, a.can_receive, a.can_issue, a.can_dispatch
    FROM store_location_access a JOIN store_locations l ON l.id = a.store_location_id
    WHERE a.user_id = ? ORDER BY l.id`, user.id);
  const global = isAdmin(user) || hasCap(user, 'stores.all', 'workshops.all') ||
    (user.roles.includes('main_storekeeper') && assigned.some((s) => s.active && s.can_view && s.store_type === 'MAIN_STORE'));
  const locations = new Map(assigned.filter((s) => Boolean(s.active)).map((s) => [Number(s.id), s]));
  const explicitIds = new Set(assigned.map((s) => Number(s.id)));
  const primaryRaw = (await repo.get('SELECT store_location_id FROM users WHERE id = ?', user.id))?.store_location_id;
  const primary = primaryRaw != null ? Number(primaryRaw) : null;
  // Explicit assignments take precedence, including revoked action grants and inactive locations.
  if (!assigned.length) {
    const home = primary ? await location(repo, primary) : await workshopStore(repo, user.workshop_id);
    if (home) locations.set(Number(home.id), { ...home, can_view: 1, can_request: 1, can_receive: 1, can_issue: 1, can_dispatch: 1, can_count: 1 });
  } else {
    // Co-located Central Workshop stores (1 = MAIN-STORES, 2 = MAIN-WORKSHOP):
    // Central staff assigned to either central store (and not locked to a remote site store)
    // can access both co-located central stores, without overriding any explicit row or leaking
    // across SITE_WORKSHOP_STORE / SITE_STORE boundaries.
    const CENTRAL_TYPES = new Set(['MAIN_STORE', 'MAIN_WORKSHOP_STORE']);
    const activeLocs = [...locations.values()].filter((s) => Boolean(s.can_view));
    const hasCentral = activeLocs.some((s) => (Number(s.id) === 1 || Number(s.id) === 2) && CENTRAL_TYPES.has(String(s.store_type || '').toUpperCase()));
    const hasSiteStore = activeLocs.some((s) => !CENTRAL_TYPES.has(String(s.store_type || '').toUpperCase()) || Number(s.id) > 2);
    if (hasCentral && !hasSiteStore) {
      for (const sid of [1, 2]) {
        if (!explicitIds.has(sid)) {
          const extra = await location(repo, sid);
          if (extra && CENTRAL_TYPES.has(String(extra.store_type || '').toUpperCase())) {
            locations.set(Number(extra.id), { ...extra, can_view: 1, can_request: 1, can_receive: 1, can_issue: 1, can_dispatch: 1, can_count: 1 });
          }
        }
      }
    }
  }
  const viewable = [...locations.values()].filter((s) => Boolean(s.can_view));
  const ids = viewable.map((s) => Number(s.id));
  const can = (id, action = 'view') => global || Boolean(locations.get(Number(id))?.[`can_${action}`]);

  const explicitActive = user.activeContext?.activeStoreExplicit && user.activeStoreId;
  const isMainKeeper = Array.isArray(user.roles) && user.roles.includes('main_storekeeper');
  const userWsId = user.activeWorkshopId || user.workshop_id || null;
  const workshopMatched = !isMainKeeper && userWsId
    ? (viewable.find((s) => Number(s.workshop_id) === Number(userWsId) && s.is_default)
      || viewable.find((s) => Number(s.workshop_id) === Number(userWsId)))
    : null;
  const mainStoreMatched = isMainKeeper
    ? viewable.find((s) => s.store_type === 'MAIN_STORE')
    : null;
  const defaultStoreMatched = viewable.find((s) => s.is_default);

  let resolvedPrimary;
  if (explicitActive && (ids.includes(user.activeStoreId) || global)) {
    resolvedPrimary = user.activeStoreId;
  } else if (ids.includes(primary)) {
    resolvedPrimary = primary;
  } else if (mainStoreMatched) {
    resolvedPrimary = mainStoreMatched.id;
  } else if (workshopMatched) {
    resolvedPrimary = workshopMatched.id;
  } else if (defaultStoreMatched) {
    resolvedPrimary = defaultStoreMatched.id;
  } else if (ids.includes(user.activeStoreId) || (global && user.activeStoreId)) {
    resolvedPrimary = user.activeStoreId;
  } else {
    resolvedPrimary = ids[0];
  }

  return {
    global, ids, can,
    primary: resolvedPrimary != null ? Number(resolvedPrimary) : undefined,
    assert(id, action) {
      if (!id || !can(id, action)) fail(403, `Tenancy / store boundary violation: You do not have authorization to ${action} in store ${id || '(unassigned)'}.`);
    },
  };
}

const location = (repo, id) => id && repo.get('SELECT * FROM store_locations WHERE id = ? AND active = TRUE', id);
async function workshopStore(repo, ws) {
  if (!ws) return null;
  return await repo.get(`SELECT l.* FROM store_location_mappings m JOIN store_locations l ON l.id = m.store_location_id
    WHERE m.legacy_store_id = ? AND l.active = TRUE ORDER BY m.is_primary DESC, m.id LIMIT 1`, ws)
    || await repo.get(`SELECT * FROM store_locations WHERE workshop_id = ? AND active = TRUE
      ORDER BY is_default DESC, id LIMIT 1`, ws);
}

async function legacyStore(repo, loc) {
  return loc.workshop_id || (await repo.get(`SELECT legacy_store_id FROM store_location_mappings
    WHERE store_location_id = ? ORDER BY is_primary DESC, id LIMIT 1`, loc.id))?.legacy_store_id || null;
}

async function workshopId(repo, user) {
  return user.activeWorkshopId || user.workshop_id || (await repo.get('SELECT id FROM workshops WHERE LOWER(code) = ?', repo.schema))?.id;
}

async function category(repo, body, item) {
  const id = idOf(body.category_id) || item?.category_id || null;
  if (id) {
    const row = await repo.get(`SELECT c.id, COALESCE(p.name, c.name) AS category FROM item_categories c
      LEFT JOIN item_categories p ON p.id = c.parent_id WHERE c.id = ?`, id);
    if (!row) fail(400, 'Unknown item category');
    return { category: row.category, category_id: id };
  }
  return { category: clean(body.category) || item?.category || null, category_id: null };
}

async function itemById(repo, value) {
  const id = idOf(value);
  if (!id) return null;
  const item = await repo.get('SELECT * FROM store_items WHERE id = ?', id);
  if (!item) fail(400, 'Unknown store item');
  return item;
}

async function assetId(repo, body, side = '') {
  const prefix = side ? `${side}_` : '';
  const id = idOf(body[`${prefix}asset_id`]);
  if (id) {
    if (!await repo.get('SELECT id FROM assets WHERE id = ?', id)) fail(400, 'Unknown asset');
    return id;
  }
  const value = clean(body[`${prefix}asset_code`] || body[`${prefix}vehicle`] || body[`${prefix}asset`]);
  return value ? (await resolveAsset(value, { record: false }, repo.coreDb())).assetId : null;
}

async function signer(repo, user, capability, delegateId) {
  const actor = await repo.get('SELECT id, full_name, username, signature, active, access_until FROM users WHERE id = ?', user.id);
  if (!actor?.active) fail(403, 'User account is inactive');
  let actingFor = null;
  if (capability) {
    const db = repo.coreDb();
    const own = await getUserAccess({ ...actor, roles: user.roles, skipDelegations: true }, { includeContext: false, db });
    if (delegateId || !own.caps.includes(capability)) {
      const granters = await repo.all(`SELECT DISTINCT u.id, u.full_name, u.username, u.access_until
        FROM stand_in_delegations d JOIN users u ON u.id = d.granter_id
        WHERE d.stand_in_id = ? AND u.active = TRUE AND d.active = TRUE AND d.revoked_at IS NULL
          AND d.start_date <= ? AND d.end_date >= ? ORDER BY u.id`, user.id, day(), day());
      for (const granter of granters) {
        if (delegateId && granter.id !== idOf(delegateId)) continue;
        granter.roles = await rolesForUser(granter.id, db);
        const access = await getUserAccess({ ...granter, skipDelegations: true }, { includeContext: false, db });
        if (access.caps.includes(capability)) { actingFor = granter; break; }
      }
      if (!actingFor) fail(403, 'You do not have an active delegation for this approval');
    }
  }
  const name = actor.full_name || actor.username;
  return { actingFor, name: actingFor ? `${name} for ${actingFor.full_name || actingFor.username}` : name, signature: actor.signature };
}

function noSelf(user, raiser, signer, action) {
  if (raiser && !isAdmin(user) && [user.id, signer.actingFor?.id].includes(raiser)) {
    fail(403, `Someone other than the person who raised this request must ${action} it.`, { own_request: true });
  }
}

async function mrnSeal(repo, id) {
  const m = await repo.get('SELECT purpose, requested_by, req_date, required_date, project_id, job_id FROM mrn WHERE id = ?', id);
  const lines = await repo.all('SELECT id, description, qty, unit FROM mrn_lines WHERE mrn_id = ? ORDER BY id', id);
  return createHash('sha256').update(JSON.stringify({ m, lines })).digest('hex');
}

async function approvalLimit(repo, user, signer, mrnId) {
  if (isAdmin(user)) return;
  const effectiveUser = signer?.actingFor
    ? { id: signer.actingFor.id, roles: signer.actingFor.roles || [], skipDelegations: true }
    : { id: user?.id, roles: user?.roles || [], approval_limit: user?.approval_limit, skipDelegations: false };
  if ((effectiveUser.roles || []).includes('admin')) return;
  const { value } = await repo.get(`SELECT ROUND(COALESCE(SUM(line_value), 0), 2) AS value FROM (
    SELECT l.qty * COALESCE(
      (SELECT g.unit_price FROM grn g WHERE g.unit_price > 0 AND g.mrn_line_id = l.id ORDER BY g.id DESC LIMIT 1),
      (SELECT g.unit_price FROM grn g WHERE g.unit_price > 0 AND (g.store_item_id = l.store_item_id
        OR LOWER(TRIM(g.description)) = LOWER(TRIM(l.description))) ORDER BY g.id DESC LIMIT 1),
      i.unit_cost, 0) AS line_value
      FROM mrn_lines l LEFT JOIN store_items i ON i.id = l.store_item_id
     WHERE l.mrn_id = ? AND NOT COALESCE(l.is_cancelled, FALSE)
  ) sub`, mrnId);
  const check = await approvalLimits.checkAsync(repo, effectiveUser, 'mrn_approve', Number(value || 0));
  if (!check.ok) {
    fail(403, approvalLimits.refusalText(check, 'This MRN is worth about'), approvalLimits.refusal(check, 'This MRN is worth about'));
  }
}

function sectionOf(category) {
  const text = String(category || '').toLowerCase();
  if (text.includes('filter')) return 'filter';
  if (text.includes('batter')) return 'battery';
  if (/tyre|tire/.test(text)) return 'tyre';
  if (/lubric|oil/.test(text)) return 'oil';
  return 'general';
}

function identity(item, description, category) {
  const name = item?.name || description;
  const section = sectionOf(category || item?.category || name);
  const bracket = section === 'filter' && /\(([^)]+)\)/.exec(name || '');
  const key = (bracket ? bracket[1] : String(name || '').replace(/\([^)]*\)/g, '')).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return { section, key: key || 'UNKNOWN', name, itemId: item?.id || null };
}

const quantitySql = `CASE WHEN counts = 1 THEN CASE WHEN kind IN ('in', 'opening', 'adjust') THEN qty ELSE -qty END ELSE 0 END`;
async function balance(repo, shelf, loc) {
  const { qty } = await repo.get(`SELECT COALESCE(SUM(${quantitySql}), 0) AS qty FROM stock_moves
    WHERE section = ? AND (item_key = ? OR store_item_id = ?) AND physical_store_id = ?`,
  shelf.section, shelf.key, shelf.itemId, loc);
  return qty;
}

async function move(repo, shelf, loc, details) {
  const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
  const counts = rule?.mode === 'cutover' && rule.cutover && details.date < rule.cutover ? 0 : 1;
  await repo.run(`INSERT INTO stock_moves (section, item_key, item_name, store_item_id, kind, qty, unit_price,
    txn_date, source_table, source_id, counts, store_id, physical_store_id, ref, asset_id, job_id, mrn_line_id, grn_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, shelf.section, shelf.key, shelf.name, shelf.itemId,
  details.kind, details.qty, details.price ?? null, details.date, details.source, details.id, counts, await legacyStore(repo, loc),
  loc.id, details.ref ?? null, details.asset ?? null, details.job ?? null, details.line ?? null, details.grn ?? null);
  return counts;
}

async function checkStock(repo, req, shelf, loc, qty, { always = false, counted = true } = {}) {
  if (!counted && !always) return;
  const global = await repo.get("SELECT value FROM settings WHERE key = 'stock.block_negative_issue'");
  const full = !always && global?.value !== '1' && await repo.get(`SELECT 1 AS counted FROM count_sessions
    WHERE store_id = ? AND scope = 'full' AND status = 'approved' AND kind IN ('all', ?) LIMIT 1`, loc.id, shelf.section);
  if (!always && global?.value !== '1' && !full) return;
  const available = await balance(repo, shelf, loc.id);
  if (available >= qty - 0.001) return;
  const short = [{ section: shelf.section, item_key: shelf.key, store_id: loc.id, name: shelf.name,
    wanted: qty, in_stock: Math.max(available, 0), store: loc.name }];
  const canOverride = !always && hasCap(req.user, 'stores.stock.override_negative');
  if (canOverride && req.body.allow_negative_override) {
    const reason = clean(req.body.override_reason);
    if (!reason || reason.length < 5) fail(400, 'Override reason (at least 5 characters) is required.');
    await repo.audit(req.user, 'stock_guard', null, 'negative_override', { short }, reason);
    return;
  }
  fail(409, `Not enough in stock. ${shelf.name}: ${available} in stock at ${loc.name}, ${qty} asked for.`, { short, can_override: canOverride });
}

// Keep prices as decimal strings at the write boundary. PostgreSQL stores them as NUMERIC(14,2).
function price(value) {
  if (value == null || value === '') return null;
  const raw = String(value).trim();
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 999999999999.99) {
    fail(400, 'Unit price must be a non-negative LKR amount');
  }
  const exact = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(raw);
  if (exact) return `${exact[1]}.${(exact[2] || '').padEnd(2, '0')}`;
  return (Math.round(num * 100) / 100).toFixed(2);
}

async function refreshCosts(repo, jobs, issues) {
  const uniqueJobs = [...new Set(jobs.filter(Boolean).map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
  const refreshedAssetMonths = new Set();
  for (const id of uniqueJobs) {
    const synced = await refreshJobTotalsAsync(repo, id);
    if (synced && Array.isArray(synced.refreshed_vmc_months) && synced.refreshed_vmc_months.length) {
      for (const ym of synced.refreshed_vmc_months) refreshedAssetMonths.add(`${id}:${ym}`);
    }
  }
  const buckets = new Map();
  for (const { asset_id, issue_date } of issues) {
    if (!asset_id || !issue_date) continue;
    const dateStr = formatDateOnly(issue_date) || '';
    const [year, month] = dateStr.split('-').map(Number);
    if (year && month) buckets.set(`${asset_id}:${year}:${month}`, [asset_id, year, month]);
  }
  for (const args of buckets.values()) await recalcVehicleMonthAsync(repo, ...args);
  return uniqueJobs.length;
}

async function cascadePrice(repo, receipt, amount) {
  const { id, mrn_line_id: line, store_item_id: item, description } = receipt;
  const issueSets = ['unit_price = ?', 'line_total = ROUND((qty * ?)::numeric, 2)'];
  const issueParams = [amount, amount];
  if (line != null) {
    issueSets.push('grn_id = CASE WHEN mrn_line_id = ? THEN COALESCE(grn_id, ?) ELSE grn_id END');
    issueParams.push(line, id);
  }
  const issueWhere = ['grn_id = ?'];
  issueParams.push(id);
  if (line != null) {
    issueWhere.push('mrn_line_id = ?');
    issueParams.push(line);
  }
  if (item != null) {
    issueWhere.push('(store_item_id = ? AND COALESCE(unit_price, 0) <= 0)');
    issueParams.push(item);
  }
  const issues = await repo.all(
    `UPDATE issues
        SET ${issueSets.join(', ')}
      WHERE ${issueWhere.join(' OR ')}
      RETURNING id, job_id, asset_id, issue_date, qty, description`,
    ...issueParams
  );
  let jobPartsUpdated = 0;
  for (const issue of issues) {
    await repo.run("UPDATE stock_moves SET unit_price = ? WHERE source_table = 'issues' AND source_id = ?", amount, issue.id);
    await repo.run('UPDATE general_item_txns SET unit_price = ? WHERE source_issue_id = ?', amount, issue.id);
    if (issue.job_id) {
      const jpConds = ["(source_type = 'issue' AND source_id = ?)", "(source_type = 'grn' AND source_id = ?)"];
      const jpArgs = [issue.job_id, issue.id, id];
      if (line != null) {
        jpConds.push('mrn_line_id = ?');
        jpArgs.push(line);
      }
      const hasJp = await repo.get(
        `SELECT id FROM job_parts
          WHERE job_id = ?
            AND (${jpConds.join(' OR ')})
          LIMIT 1`,
        ...jpArgs
      );
      if (!hasJp) {
        const hasGit = await repo.get('SELECT id FROM general_item_txns WHERE source_issue_id = ? LIMIT 1', issue.id);
        if (!hasGit) {
          await repo.run(
            `INSERT INTO job_parts (job_id, mrn_line_id, description, qty, unit_price, source_type, source_id)
             VALUES (?, ?, ?, ?, ?, 'issue', ?)`,
            issue.job_id, line || null, issue.description || description || 'Store Issue', issue.qty || 1, amount, issue.id
          );
          jobPartsUpdated++;
        }
      }
    }
  }
  const ids = issues.map((i) => i.id);
  const partWhere = ["(source_type = 'grn' AND source_id = ?)"];
  const partParams = [amount, id];
  if (line != null) {
    partWhere.push('mrn_line_id = ?');
    partParams.push(line);
  }
  if (ids.length) {
    partWhere.push(`(source_type = 'issue' AND source_id IN (${marks(ids)}))`);
    partParams.push(...ids);
    partWhere.push(`(source_type = 'return' AND source_id IN (SELECT id FROM issue_returns WHERE issue_id IN (${marks(ids)})))`);
    partParams.push(...ids);
  }
  const parts = await repo.all(
    `UPDATE job_parts SET unit_price = ?
      WHERE ${partWhere.join(' OR ')}
      RETURNING job_id`,
    ...partParams
  );
  jobPartsUpdated += parts.length;
  const general = item
    ? await repo.all(
        `UPDATE general_item_txns SET unit_price = ?
          WHERE store_item_id = ? AND COALESCE(unit_price, 0) <= 0
          RETURNING job_id`,
        amount, item
      )
    : [];
  if (item) {
    await repo.run('UPDATE store_items SET unit_cost = ? WHERE id = ?', amount, item);
  } else if (description) {
    const matched = await repo.get('SELECT id FROM store_items WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1', description);
    if (matched) await repo.run('UPDATE store_items SET unit_cost = ? WHERE id = ?', amount, matched.id);
  }
  await repo.run("UPDATE stock_moves SET unit_price = ? WHERE source_table = 'grn' AND source_id = ?", amount, id);
  const mrn = receipt.mrn_id && await repo.get('SELECT job_id FROM mrn WHERE id = ?', receipt.mrn_id);
  const jobsRefreshed = await refreshCosts(repo, [...parts, ...issues, ...general].map((r) => r.job_id).concat(mrn?.job_id), issues);
  return { issuesUpdated: issues.length, jobPartsUpdated, jobsRefreshed };
}

module.exports = { fail, clean, day, marks, idOf, storeScope, location, workshopStore, legacyStore, workshopId,
  category, itemById, assetId, signer, noSelf, mrnSeal, approvalLimit, identity, quantitySql, balance, move, checkStock,
  price, refreshCosts, cascadePrice };
