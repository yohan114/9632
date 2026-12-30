'use strict';

// Portable PostgreSQL 16+ persistence for the access-control screen.
const repo = require('../db/repos/authRepo');
const { formatDateOnly } = require('../db/adapter');
const capabilities = require('./capabilities');
const permissions = require('./permissions');

const BUILT_IN_ROLES = [
  { name: 'admin', label: 'Administrator', description: 'Full unrestricted access across every module, workshop, store, and security control' },
  { name: 'storekeeper', label: 'Workshop Storekeeper', description: 'Operates workshop store inventory, MRNs, GRNs, issues, oils, filters, batteries, and tools' },
  { name: 'main_storekeeper', label: 'Main Stores Storekeeper', description: 'Operates Central Main Stores and oversees multi-store stock transfers and replenishments' },
  { name: 'site_storekeeper', label: 'Site Storekeeper', description: 'Operates an assigned project site store for receipts, issues, MRNs, and fuel logs' },
  { name: 'fabrication_officer', label: 'Fabrication Officer', description: 'Manages fabrication job cards, drawings, labour logs, and fabrication costing sheets' },
  { name: 'transport_manager', label: 'Transport Manager', description: 'Certifies job requests, oversees fleet operations, fuel requests, hire allocations, and running charts' },
  { name: 'assistant_transport_manager', label: 'Transport Assistant Manager', description: 'Raises job requests, manages fleet documents, projects, fuel requests, and running charts' },
  { name: 'transport_assistant_manager', label: 'Transport Assistant Manager (Site)', description: 'Site transport assistant manager for job requests, fleet documents, fuel requests, and running charts' },
  { name: 'transport_assistant', label: 'Transport Assistant', description: 'Assists with transport fuel requests, running charts, and fleet status visibility' },
  { name: 'operational_manager', label: 'Operational Manager', description: 'Approves job requests, MRNs, attendance sign-offs, purchasing, fuel, hire, and fleet analytics' },
  { name: 'manager', label: 'Manager', description: 'Executive workshop and operations manager with approvals, costing, and governance oversight' },
  { name: 'workshop', label: 'Workshop / Mechanic Supervisor', description: 'Supervises workshop floor repairs, opens job cards, logs daily work, and certifies MRNs' },
  { name: 'fuel_officer', label: 'Fuel Officer / Bowser Clerk', description: 'Manages site fuel dispensing, tank deliveries, dips, and pump readings' },
  { name: 'pump_operator', label: 'Site Pump Operator', description: 'Site-locked pump operator: issues fuel against approved requests, adds tank deliveries, and submits change requests' },
  { name: 'fuel_requester', label: 'Site Fuel Requester', description: 'Site-scoped requester: raises transport fuel and running chart requests' },
  { name: 'accountant', label: 'Cost Accountant / Finance', description: 'Financial costing, hire billing, fuel prices, hydraulic ledger, and profitability reports' },
  { name: 'hydraulic_cashier', label: 'Hydraulic Shop Cashier', description: 'Hydraulic hose invoicing, receipts, inventory adjustments, and bench jobs (wholesale costs masked)' },
  { name: 'hydraulic_ho_accounts', label: 'Hydraulic HO Accounts', description: 'Head Office Accounts approval for hydraulic labour bills, general ledger, and financial reconciliation' },
  { name: 'hydraulic_ws_accounts', label: 'Hydraulic Workshop Accounts', description: 'Workshop Accounts settlement and payment of approved hydraulic labour bills and receipts' },
  { name: 'hydraulic_executive', label: 'Hydraulic Executive (DGM / Chairman)', description: 'Read-only executive oversight across Hydraulic billing, job profit, labour bills, and ledger' },
  { name: 'purchase_head_office', label: 'Purchasing Officer — Head Office', description: 'Handles Head Office procurement channel, POs, and vendor master records' },
  { name: 'purchase_local', label: 'Purchasing Officer — Local', description: 'Handles Local purchasing channel and local vendor purchase orders' },
  { name: 'viewer', label: 'Viewer', description: 'Read-only access across operational, fleet, store, and reporting views' },
  { name: 'engineer', label: 'Mechanical / Workshop Engineer', description: 'Reviews and approves outsourced repairs, certifies services, and oversees workshop engineering' },
  { name: 'assistant_engineer', label: 'Assistant Engineer', description: 'Assists with engineering approvals, job cards, field repairs, and outsourced service reviews' },
];

// Option 1 SoD hygiene for fresh baseline seeding: prevent SOD-JOB-01 (jobs.create + jobs.close)
// on freshly seeded default templates while never overwriting existing production role_capabilities rows.
const FRESH_SEED_CAP_EXCLUSIONS = new Map([
  ['workshop', new Set(['jobs.close'])],
  ['manager', new Set(['jobs.create'])],
]);

function defaultCapsForRole(roleName) {
  if (roleName === 'admin') return capabilities.CAP_KEYS.slice();
  const excluded = FRESH_SEED_CAP_EXCLUSIONS.get(roleName);
  return capabilities.capsForRole(roleName).filter((cap) => !excluded || !excluded.has(cap));
}

/**
 * Idempotently backfill built-in roles, role_permissions, and role_capabilities in PostgreSQL 16+.
 * Uses ON CONFLICT DO NOTHING so existing admin edits and explicit revocations (granted = FALSE / level = 'none')
 * are never overwritten on restart, deploy, or re-migration.
 */
async function ensureRoleDefaultsPg(db = coreDb()) {
  const roleNames = BUILT_IN_ROLES.map((r) => r.name);
  const roleLabels = BUILT_IN_ROLES.map((r) => r.label);
  const roleDescriptions = BUILT_IN_ROLES.map((r) => r.description);

  const permRoles = [];
  const permModules = [];
  const permLevels = [];
  for (const [role, matrix] of Object.entries(permissions.DEFAULT_MATRIX)) {
    for (const mod of permissions.MODULE_KEYS) {
      permRoles.push(role);
      permModules.push(mod);
      permLevels.push(matrix[mod] || 'none');
    }
  }

  const capRoles = [];
  const capKeys = [];
  for (const role of Object.keys(permissions.DEFAULT_MATRIX)) {
    for (const cap of defaultCapsForRole(role)) {
      capRoles.push(role);
      capKeys.push(cap);
    }
  }

  if (db.client === 'postgres') {
    await db.query("SELECT setval(pg_get_serial_sequence('core.roles', 'id'), COALESCE(MAX(id), 1), COUNT(*) > 0) FROM core.roles");
    const rRes = await db.run(
      `INSERT INTO core.roles (name, label, description, is_system, active, created_at)
       SELECT n, l, d, TRUE, TRUE, CURRENT_TIMESTAMP
         FROM UNNEST(?::text[], ?::text[], ?::text[]) AS t(n, l, d)
       ON CONFLICT (name) DO NOTHING`,
      [roleNames, roleLabels, roleDescriptions]
    );
    const pRes = await db.run(
      `INSERT INTO core.role_permissions (role, module, level)
       SELECT r, m, l
         FROM UNNEST(?::text[], ?::text[], ?::text[]) AS t(r, m, l)
       ON CONFLICT (role, module) DO NOTHING`,
      [permRoles, permModules, permLevels]
    );
    const cRes = await db.run(
      `INSERT INTO core.role_capabilities (role, capability, granted, updated_at)
       SELECT r, c, TRUE, CURRENT_TIMESTAMP
         FROM UNNEST(?::text[], ?::text[]) AS t(r, c)
       ON CONFLICT (role, capability) DO NOTHING`,
      [capRoles, capKeys]
    );
    return {
      rolesInserted: Number(rRes?.changes || 0),
      permissionsInserted: Number(pRes?.changes || 0),
      capabilitiesInserted: Number(cRes?.changes || 0),
    };
  }

  let rolesInserted = 0;
  let permissionsInserted = 0;
  let capabilitiesInserted = 0;
  for (const r of BUILT_IN_ROLES) {
    const res = await db.run(
      `INSERT INTO core.roles (name, label, description, is_system, active, created_at)
       VALUES (?, ?, ?, TRUE, TRUE, CURRENT_TIMESTAMP) ON CONFLICT (name) DO NOTHING`,
      [r.name, r.label, r.description]
    );
    rolesInserted += Number(res?.changes || 0);
  }
  for (let i = 0; i < permRoles.length; i++) {
    const res = await db.run(
      'INSERT INTO core.role_permissions (role, module, level) VALUES (?, ?, ?) ON CONFLICT (role, module) DO NOTHING',
      [permRoles[i], permModules[i], permLevels[i]]
    );
    permissionsInserted += Number(res?.changes || 0);
  }
  for (let i = 0; i < capRoles.length; i++) {
    const res = await db.run(
      'INSERT INTO core.role_capabilities (role, capability, granted, updated_at) VALUES (?, ?, TRUE, CURRENT_TIMESTAMP) ON CONFLICT (role, capability) DO NOTHING',
      [capRoles[i], capKeys[i]]
    );
    capabilitiesInserted += Number(res?.changes || 0);
  }
  return { rolesInserted, permissionsInserted, capabilitiesInserted };
}

const coreDb = () => repo.coreDb();
const bad = (status, msg) => { const e = new Error(msg); e.status = status; throw e; };
const isAdmin = (user) => !!user?.roles?.includes('admin');
const marks = (values) => values.map(() => '?').join(', ');
const today = () => new Date().toISOString().slice(0, 10);
const roleRow = async (name, db = coreDb()) => repo.normalizeRow(
  await db.get('SELECT id, name, label, description, is_system, active, require_mfa, created_at FROM core.roles WHERE name = ?', [name])
);
const getUserAccess = (user) => repo.getUserAccess(user);

async function capsForRoles(roles, db = coreDb()) {
  if (!roles?.length) return [];
  if (roles.includes('admin')) return capabilities.CAP_KEYS.slice();
  const rows = await db.all(`SELECT DISTINCT capability FROM core.role_capabilities WHERE granted = TRUE AND role IN (${marks(roles)})`, roles);
  return rows.map((r) => r.capability).filter(capabilities.isCapability).sort();
}

function levelsFromRows(rows) {
  const levels = Object.fromEntries(permissions.MODULE_KEYS.map((m) => [m, 'none']));
  for (const { module, level } of rows) {
    if (Object.hasOwn(levels, module) && permissions.rank(level) > permissions.rank(levels[module])) levels[module] = level;
  }
  return levels;
}

async function levelsForRoles(roles, db = coreDb()) {
  if (roles?.includes('admin')) return Object.fromEntries(permissions.MODULE_KEYS.map((m) => [m, 'full']));
  const rows = roles?.length
    ? await db.all(`SELECT module, level FROM core.role_permissions WHERE role IN (${marks(roles)})`, roles)
    : [];
  return levelsFromRows(rows);
}

async function getMatrix(db = coreDb()) {
  const roles = (await db.all('SELECT name, label, COALESCE(active, TRUE) AS active FROM core.roles ORDER BY COALESCE(active, TRUE) DESC, id'))
    .map((r) => ({ ...r, active: Number(r.active) }));
  const rows = await db.all('SELECT role, module, level FROM core.role_permissions');
  const byRole = new Map();
  for (const row of rows) {
    if (!byRole.has(row.role)) byRole.set(row.role, []);
    byRole.get(row.role).push(row);
  }
  const grid = Object.fromEntries(roles.map(({ name }) => [name, name === 'admin'
    ? Object.fromEntries(permissions.MODULE_KEYS.map((m) => [m, 'full'])) : levelsFromRows(byRole.get(name) || [])]));
  return { sections: permissions.SECTIONS, modules: permissions.MODULES, levels: permissions.LEVELS, roles, grid };
}

async function setPermission(db, role, module, level) {
  if (role === 'admin') bad(400, 'Admin always has full access and cannot be changed');
  if (!permissions.MODULE_KEYS.includes(module)) bad(400, `Unknown module ${module}`);
  if (!permissions.LEVELS.includes(level)) bad(400, 'Level must be none/view/add/edit/full');
  await db.run(`INSERT INTO core.role_permissions (role, module, level) VALUES (?, ?, ?)
    ON CONFLICT(role, module) DO UPDATE SET level = excluded.level`, [role, module, level]);
}

async function setCapability(db, role, capability, granted) {
  if (role === 'admin') bad(400, 'Admin always holds every permission and cannot be changed');
  if (!capabilities.isCapability(capability)) bad(400, `Unknown permission: ${capability}`);
  await db.run(`INSERT INTO core.role_capabilities (role, capability, granted, updated_at) VALUES (?, ?, ? = 1, CURRENT_TIMESTAMP)
    ON CONFLICT(role, capability) DO UPDATE SET granted = excluded.granted, updated_at = excluded.updated_at`, [role, capability, Number(granted)]);
}

async function setUserPermission(db, userId, section, level, updatedBy = null) {
  if (!permissions.MODULE_KEYS.includes(section)) bad(400, `Unknown section ${section}`);
  if (!permissions.LEVELS.includes(level)) bad(400, 'Level must be none/view/add/edit/full');
  await db.run(`INSERT INTO core.user_permissions (user_id, section, level, updated_by, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, section) DO UPDATE SET level = excluded.level, updated_by = excluded.updated_by, updated_at = excluded.updated_at`, [userId, section, level, updatedBy]);
}

async function removeUserPermission(db, userId, section) {
  await db.run('DELETE FROM core.user_permissions WHERE user_id = ? AND section = ?', [userId, section]);
}

async function setUserCapability(db, userId, capability, granted, updatedBy = null) {
  if (!capabilities.isCapability(capability)) bad(400, `Unknown permission: ${capability}`);
  await db.run(`INSERT INTO core.user_capabilities (user_id, capability, granted, updated_by, updated_at) VALUES (?, ?, ? = 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id, capability) DO UPDATE SET granted = excluded.granted, updated_by = excluded.updated_by, updated_at = excluded.updated_at`, [userId, capability, Number(Boolean(granted)), updatedBy]);
}

async function removeUserCapability(db, userId, capability) {
  await db.run('DELETE FROM core.user_capabilities WHERE user_id = ? AND capability = ?', [userId, capability]);
}

async function clearUserOverrides(db, userId) {
  await db.run('DELETE FROM core.user_permissions WHERE user_id = ?', [userId]);
  await db.run('DELETE FROM core.user_capabilities WHERE user_id = ?', [userId]);
}

async function hydratedActor(actor) {
  if (!actor || isAdmin(actor) || (Array.isArray(actor.caps) && actor.permissions)) return actor;
  const resolved = await repo.getUserAccess(actor, { includeContext: false });
  return {
    ...actor,
    caps: Array.isArray(actor.caps) ? actor.caps : resolved.caps,
    permissions: actor.permissions || resolved.permissions,
  };
}

function assertNotSelf(actor, targetId) {
  if (actor?.id && targetId && Number(actor.id) === Number(targetId)) bad(403, 'You cannot modify your own access permissions.');
}

function assertCanGrantCaps(actor, caps) {
  if (isAdmin(actor)) return;
  const held = Array.isArray(actor?.caps) ? actor.caps : [];
  const missing = caps.filter((cap) => !held.includes(cap));
  if (missing.length) bad(403, `You can only give permissions you hold yourself. Not yours: ${missing.map((cap) => capabilities.get(cap)?.label || cap).join('; ')}`);
}

function assertCanSetLevel(actor, module, level) {
  if (isAdmin(actor)) return;
  const mine = actor?.permissions ? (actor.permissions[module] || 'none') : 'none';
  if (permissions.rank(level) > permissions.rank(mine)) bad(403, `You can only set ${module} as high as your own clearance (${mine}).`);
}

async function assertCanAssignRoles(rawActor, roles, db = coreDb()) {
  const actor = await hydratedActor(rawActor);
  if (isAdmin(actor)) return;
  if (roles.includes('admin')) bad(403, 'Only an admin can give the admin role.');
  for (const role of roles) {
    const missing = (await capsForRoles([role], db)).filter((cap) => !actor?.caps?.includes(cap));
    if (missing.length) bad(403, `You cannot give the role "${role}": it has permissions you do not hold (${missing.length}).`);
    const levels = await levelsForRoles([role], db);
    for (const [m, need] of Object.entries(levels)) {
      if (permissions.rank(need) > permissions.rank(actor?.permissions?.[m])) {
        bad(403, `You cannot give the role "${role}": it has more ${m} clearance than you (${need}).`);
      }
    }
  }
}

async function rolesForPerson(userId, db = coreDb()) {
  const rows = await db.all(`SELECT r.id, r.name, r.label FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id
    WHERE ur.user_id = ? ORDER BY r.id`, [userId]);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

async function assertCanManageUser(rawActor, targetId, db = coreDb()) {
  const actor = await hydratedActor(rawActor);
  if (isAdmin(actor)) return;
  const roles = (await rolesForPerson(targetId, db)).map((r) => r.name);
  if (roles.includes('admin')) bad(403, 'Only an admin can change an admin account.');
  try {
    await assertCanAssignRoles(actor, roles, db);
    const user = await db.get('SELECT access_until FROM core.users WHERE id = ?', [targetId]);
    const { caps } = await getUserAccess({ id: targetId, roles, access_until: user?.access_until, skipDelegations: true });
    if (caps.some((cap) => !actor?.caps?.includes(cap))) throw new Error('Target holds capabilities outside your own');
  } catch (_) {
    bad(403, 'You can only change accounts whose access is within your own. Ask an admin.');
  }
}

async function activeAdminIds(db = coreDb()) {
  const rows = await db.all(`SELECT DISTINCT u.id FROM core.users u JOIN core.user_roles ur ON ur.user_id = u.id
    JOIN core.roles r ON r.id = ur.role_id WHERE r.name = 'admin' AND u.active = TRUE`);
  return rows.map((r) => Number(r.id));
}

function recordAudit(entry, db) {
  if (!db) return repo.auditAsync(entry);
  const { userId = null, entity, entityId = null, action, before = null, after = null, reason = null } = entry;
  return db.run(`INSERT INTO core.audit_log (user_id, entity, entity_id, action, before_json, after_json, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, [userId, entity, entityId, action, before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after), reason]);
}

// Approval limits: only active roles that actually grant the approval can contribute a limit.
const KINDS = {
  mrn_approve: { label: 'Approve an MRN', measure: 'Estimated value: quantity × last price paid', caps: ['stores.mrn.approve'] },
  job_close: { label: 'Close a job card fully', measure: 'Total cost of the job', caps: ['jobs.close', 'jobs.close_on_date', 'jobs.triage'] },
};
const kindKeys = Object.keys(KINDS);
const limitRow = (db, role, kind) => db.get('SELECT max_amount FROM core.approval_limits WHERE role = ? AND kind = ?', [role, kind]);

async function approvalScreen(db = coreDb()) {
  const roles = await db.all(`SELECT name, COALESCE(NULLIF(label, ''), name) AS label, COALESCE(active, TRUE) AS active
    FROM core.roles WHERE name <> 'admin' ORDER BY COALESCE(active, TRUE) DESC, label`);
  const rows = await db.all('SELECT role, kind, max_amount FROM core.approval_limits');
  const grants = await db.all(`SELECT role, capability FROM core.role_capabilities WHERE granted = TRUE
    AND capability IN (${marks(kindKeys.flatMap((k) => KINDS[k].caps))})`, kindKeys.flatMap((k) => KINDS[k].caps));
  return {
    kinds: kindKeys.map((key) => ({ key, label: KINDS[key].label, measure: KINDS[key].measure })),
    roles: roles.map(({ name, label, active }) => {
      const gives = Object.fromEntries(kindKeys.map((kind) => [kind, !!active && grants.some((g) => g.role === name && KINDS[kind].caps.includes(g.capability))]));
      const limits = Object.fromEntries(rows.filter((r) => r.role === name).map((r) => [r.kind, Number(r.max_amount)]));
      return { name, label, active: !!active, gives, limits };
    }).filter(({ gives, limits }) => kindKeys.some((k) => gives[k] || limits[k] != null)),
  };
}

async function rolesGiving(db, roles, kind) {
  if (!roles?.length) return [];
  const { caps } = KINDS[kind];
  return (await db.all(`SELECT DISTINCT rc.role FROM core.role_capabilities rc
    JOIN core.roles r ON r.name = rc.role AND COALESCE(r.active, TRUE) = TRUE
    WHERE rc.granted = TRUE AND rc.role IN (${marks(roles)}) AND rc.capability IN (${marks(caps)})`, [...roles, ...caps])).map((r) => r.role);
}

async function limitFor(db, user, kind) {
  if (isAdmin(user)) return null;
  let best = 0;
  if (user.id && !user.skipDelegations) {
    for (const { granter_id } of await activeDelegations(user.id, true, db)) {
      const roles = (await rolesForPerson(granter_id, db)).map((r) => r.name);
      if (!(await rolesGiving(db, roles, kind)).length) continue;
      const limit = await limitFor(db, { roles, skipDelegations: true }, kind);
      if (limit == null) return null;
      best = Math.max(best, limit);
    }
  }
  const giving = await rolesGiving(db, user.roles, kind);
  if (!giving.length && !best) return null;
  for (const role of giving) {
    const row = await limitRow(db, role, kind);
    if (!row) return null;
    best = Math.max(best, Number(row.max_amount));
  }
  return best;
}

async function setApprovalLimit(db, actor, role, kind, amount) {
  if (!Object.hasOwn(KINDS, kind)) bad(400, `Unknown approval kind: ${kind}`);
  const r = await roleRow(String(role || ''), db);
  if (!r) bad(404, `No role called "${role}"`);
  if (r.name === 'admin') bad(400, 'Admin never has a limit.');
  const clear = amount == null || String(amount).trim() === '';
  let value = null;
  if (!clear) {
    value = Number(String(amount).replace(/,/g, ''));
    if (!Number.isFinite(value) || value < 0) bad(400, 'The limit must be an amount of 0 or more — or empty for no limit.');
    value = Math.round(value * 100) / 100;
  }
  if (!isAdmin(actor)) {
    if (!(await rolesGiving(db, actor.roles, kind)).length) bad(403, 'You can only set limits for approvals you give yourself. Ask an admin.');
    if (actor.roles.includes(r.name)) bad(403, 'You cannot change the limit of your own role. Ask an admin.');
    const mine = await limitFor(db, actor, kind);
    if (mine != null && (clear || value > mine)) bad(403, `You can only set limits up to your own (Rs ${Math.round(mine).toLocaleString('en-US')}). Ask an admin.`);
  }
  const before = await limitRow(db, r.name, kind);
  if (clear) await db.run('DELETE FROM core.approval_limits WHERE role = ? AND kind = ?', [r.name, kind]);
  else await db.run(`INSERT INTO core.approval_limits (role, kind, max_amount, updated_by, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(role, kind) DO UPDATE SET max_amount = excluded.max_amount, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  [r.name, kind, value, actor.id]);
  const saved = { role: r.name, kind, max_amount: value };
  await recordAudit({ userId: actor.id, entity: 'approval_limit', entityId: r.id, action: clear ? 'clear' : 'set',
    before: { ...saved, max_amount: before ? Number(before.max_amount) : null }, after: saved }, db);
  return saved;
}

// Preserve the delegation payload (including numeric `active` and date-only strings).
function delegationView(row) {
  const date = (v) => (v instanceof Date ? formatDateOnly(v) : v);
  return { ...row, id: Number(row.id), granter_id: Number(row.granter_id), stand_in_id: Number(row.stand_in_id),
    created_by: Number(row.created_by), revoked_by: row.revoked_by == null ? null : Number(row.revoked_by),
    active: Number(row.active), start_date: date(row.start_date), end_date: date(row.end_date) };
}

async function listDelegations(actor, limit, db = coreDb()) {
  const params = isAdmin(actor) ? [] : [actor.id, actor.id];
  const where = params.length ? 'WHERE d.granter_id = ? OR d.stand_in_id = ?' : '';
  params.push(Math.min(Math.max(Math.trunc(Number(limit)) || 100, 1), 500));
  return (await db.all(`SELECT d.*, gu.username AS granter_username, gu.full_name AS granter_full_name,
    su.username AS stand_in_username, su.full_name AS stand_in_full_name, cu.username AS created_by_username,
    cu.full_name AS created_by_full_name, ru.username AS revoked_by_username
    FROM core.stand_in_delegations d JOIN core.users gu ON gu.id = d.granter_id
    JOIN core.users su ON su.id = d.stand_in_id LEFT JOIN core.users cu ON cu.id = d.created_by
    LEFT JOIN core.users ru ON ru.id = d.revoked_by ${where} ORDER BY d.id DESC LIMIT ?`, params)).map(delegationView);
}

async function activeDelegations(userId, asStandIn, db = coreDb()) {
  const granterFields = asStandIn ? ', gu.username AS granter_username, gu.full_name AS granter_full_name' : '';
  const granterJoin = asStandIn ? 'JOIN core.users gu ON gu.id = d.granter_id AND gu.active = TRUE' : '';
  const column = asStandIn ? 'stand_in_id' : 'granter_id';
  const date = today();
  return (await db.all(`SELECT d.*, su.username AS stand_in_username, su.full_name AS stand_in_full_name ${granterFields}
    FROM core.stand_in_delegations d JOIN core.users su ON su.id = d.stand_in_id AND su.active = TRUE ${granterJoin}
    WHERE d.${column} = ? AND d.active = TRUE AND d.revoked_at IS NULL AND d.start_date <= ? AND d.end_date >= ?
    ORDER BY d.id DESC`, [userId, date, date])).map(delegationView);
}

function validateDates(start, end) {
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  const valid = (s) => isoDate.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
  if (!valid(start)) bad(400, 'Start date must be in YYYY-MM-DD format');
  if (!valid(end)) bad(400, 'End date must be in YYYY-MM-DD format');
  if (start > end) bad(400, 'Start date cannot be after end date');
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
  if (days > 30) bad(400, `A hand-over cannot exceed 30 days (requested: ${days} days)`);
}

async function createDelegation(db, actor, { granter_id, stand_in_id, start_date, end_date, reason }) {
  const granterId = Number(granter_id);
  const standInId = Number(stand_in_id);
  const why = String(reason || '').trim();
  if (![granterId, standInId].every((id) => Number.isSafeInteger(id) && id > 0)) bad(400, 'Granter and stand-in users are required');
  if (granterId === standInId) bad(400, 'Cannot delegate approvals to yourself');
  if (!why) bad(400, 'A reason is required (e.g., annual leave, medical leave)');
  if (Number(actor.id) !== granterId && !isAdmin(actor)) bad(403, 'You can only hand over your own approvals (an administrator can set it up on your behalf).');
  validateDates(start_date, end_date);
  // Consistent lock order prevents concurrent requests from creating reciprocal overlaps.
  const accounts = await db.all(`SELECT id, active FROM core.users WHERE id IN (?, ?) ORDER BY id${db.client === 'postgres' ? ' FOR UPDATE' : ''}`, [granterId, standInId]);
  if (!accounts.some((u) => Number(u.id) === granterId && u.active)) bad(400, 'Granter account is inactive or not found');
  if (!accounts.some((u) => Number(u.id) === standInId && u.active)) bad(400, 'Stand-in account is inactive or not found');
  const cycle = await db.get(`SELECT id FROM core.stand_in_delegations WHERE granter_id = ? AND stand_in_id = ?
    AND active = TRUE AND revoked_at IS NULL AND NOT (end_date < ? OR start_date > ?)`, [standInId, granterId, start_date, end_date]);
  if (cycle) bad(400, 'Circular delegation: this stand-in has already delegated approvals to you during overlapping dates');
  const { lastInsertRowid: id } = await db.run(`INSERT INTO core.stand_in_delegations (granter_id, stand_in_id, start_date, end_date, reason, active, created_by)
    VALUES (?, ?, ?, ?, ?, TRUE, ?)`, [granterId, standInId, start_date, end_date, why, actor.id], { returning: 'id' });
  await recordAudit({ userId: actor.id, entity: 'stand_in_delegation', entityId: id, action: 'create',
    after: { granter_id: granterId, stand_in_id: standInId, start_date, end_date, reason: why } }, db);
  return delegationView(await db.get('SELECT * FROM core.stand_in_delegations WHERE id = ?', [id]));
}

async function revokeDelegation(db, actor, delegationId, reason = 'Cancelled early') {
  const id = Number(delegationId);
  if (!Number.isSafeInteger(id) || id <= 0) bad(400, 'Delegation not found');
  const d = await db.get('SELECT * FROM core.stand_in_delegations WHERE id = ?', [id]);
  if (!d) bad(400, 'Delegation not found');
  if (!d.active || d.revoked_at) bad(400, 'Delegation is already inactive or revoked');
  if (![d.granter_id, d.stand_in_id].some((n) => Number(actor.id) === Number(n)) && !isAdmin(actor)) {
    bad(403, 'Only the manager, the stand-in, or an administrator can end this hand-over.');
  }
  const updated = await db.run(`UPDATE core.stand_in_delegations SET active = FALSE, revoked_at = CAST(CURRENT_TIMESTAMP AS TEXT),
    revoked_by = ?, revoked_reason = ? WHERE id = ? AND active = TRUE AND revoked_at IS NULL`, [actor.id, String(reason || '').trim() || null, id]);
  if (!updated.changes) bad(400, 'Delegation is already inactive or revoked');
  await recordAudit({ userId: actor.id, entity: 'stand_in_delegation', entityId: id, action: 'revoke', reason }, db);
  return delegationView(await db.get('SELECT * FROM core.stand_in_delegations WHERE id = ?', [id]));
}

module.exports = {
  BUILT_IN_ROLES, FRESH_SEED_CAP_EXCLUSIONS, defaultCapsForRole, ensureRoleDefaultsPg,
  coreDb, bad, isAdmin, roleRow, getUserAccess, capsForRoles, levelsForRoles, getMatrix, setPermission, setCapability,
  setUserPermission, removeUserPermission, setUserCapability, removeUserCapability, clearUserOverrides, assertNotSelf, assertCanGrantCaps, assertCanSetLevel,
  assertCanAssignRoles, rolesForPerson, assertCanManageUser, activeAdminIds, recordAudit,
  approvalScreen, setApprovalLimit, listDelegations, activeDelegations, createDelegation, revokeDelegation,
};
