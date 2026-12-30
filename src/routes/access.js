'use strict';

// Access Control — roles, what each role may do, and each role's section clearance.
//
//   GET  /matrix                 the clearance board (role × module level)
//   POST /matrix                 set one board cell
//   GET  /roles                  every role, with its permissions and how many people hold it
//   POST /roles                  create a role (optionally a copy of an existing one)
//   PATCH /roles/:name           rename / describe / retire / reinstate a role
//   GET  /capabilities           the permission catalogue and every role's grants
//   POST /capabilities           give or take away one permission from one role
//   GET  /approval-limits        each role's money limit per kind of approval
//   PUT  /approval-limits        set or clear one role's limit (src/lib/approval_limits.js)
//
// Every change is audited, and all of it is subject to src/lib/access_rules.js: you can only give
// what you hold, only an admin touches the admin role, and there is always an active admin.

const express = require('express');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const permissions = require('../lib/permissions');
const capabilities = require('../lib/capabilities');
const access = require('../lib/access_async');
const repo = require('../db/repos/authRepo');
const { coreDb, bad, roleRow, getUserAccess } = access;
const sod = require('../lib/sod');

const toBool = (v) => v === true || v === 1 || v === '1' || v === 'true';
const asNum = (v) => (v == null ? v : Number(v));
const asTime = (v) => (v instanceof Date ? repo.toDbTime(v.getTime()) : v);
const storeFlags = ['can_view', 'can_receive', 'can_issue', 'can_dispatch', 'can_count', 'can_request'];
const storeOrder = `CASE sl.store_type
  WHEN 'MAIN_STORE' THEN 1
  WHEN 'MAIN_WORKSHOP_STORE' THEN 2
  WHEN 'SITE_STORE' THEN 3
  WHEN 'SITE_WORKSHOP_STORE' THEN 4
  ELSE 5 END, sl.name ASC`;

async function userStoreLocations(db, userId) {
  try {
    const rows = await db.all(`SELECT sla.*, sl.name AS store_name, sl.code AS store_code, sl.store_type,
      sl.workshop_id, sl.project_id, sl.active AS store_active
      FROM core.store_location_access sla JOIN core.store_locations sl ON sl.id = sla.store_location_id
      WHERE sla.user_id = ? ORDER BY ${storeOrder}`, [userId]);
    return rows.map((row) => {
      const out = { ...row, created_at: asTime(row.created_at) };
      for (const key of ['id', 'user_id', 'store_location_id', 'workshop_id', 'project_id', 'store_active', ...storeFlags]) {
        if (Object.hasOwn(out, key)) out[key] = asNum(out[key]);
      }
      return out;
    });
  } catch (_) {
    return [];
  }
}

async function listStoreLocations(db) {
  try {
    const rows = await db.all(`SELECT id, code, name, store_type, workshop_id, project_id, active, is_default
      FROM core.store_locations sl WHERE sl.active = TRUE ORDER BY ${storeOrder}`);
    return rows.map((s) => ({ ...s, id: Number(s.id), workshop_id: asNum(s.workshop_id), project_id: asNum(s.project_id) }));
  } catch (_) {
    return [];
  }
}

async function defaultWorkshopId(db) {
  try {
    const row = await db.get('SELECT id FROM core.workshops WHERE id = 1 OR is_default = TRUE ORDER BY (id = 1) DESC, id LIMIT 1');
    return row ? Number(row.id) : null;
  } catch (_) {
    return null;
  }
}

async function safeProjects(db) {
  try {
    return (await db.all('SELECT id, code, name FROM core.projects WHERE active = TRUE ORDER BY name'))
      .map((p) => ({ ...p, id: Number(p.id) }));
  } catch (_) {
    return [];
  }
}

async function safeTanks(db) {
  try {
    return (await db.all('SELECT id, code, name, project_id FROM core.fuel_tanks WHERE active = TRUE ORDER BY name'))
      .map((t) => ({ ...t, project_id: asNum(t.project_id) }));
  } catch (_) {
    return [];
  }
}

async function safeAllRoles(db) {
  return (await db.all('SELECT id, name, label, active FROM core.roles WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'))
    .map((r) => ({ id: Number(r.id), name: r.name, label: r.label, active: Number(toBool(r.active ?? true)) }));
}

const router = express.Router();

const clean = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

async function describeRoles(db = coreDb()) {
  const holders = new Map((await db.all(`SELECT r.name, COUNT(u.id) n FROM core.roles r
      JOIN core.user_roles ur ON ur.role_id = r.id JOIN core.users u ON u.id = ur.user_id AND u.active = TRUE
      GROUP BY r.name`)).map((r) => [r.name, Number(r.n)]));
  const roles = await db.all('SELECT name, label, description, is_system, active, require_mfa, created_at FROM core.roles ORDER BY active DESC, id');
  const grants = new Map();
  for (const { role, capability } of await db.all('SELECT role, capability FROM core.role_capabilities WHERE granted = TRUE')) {
    if (!capabilities.isCapability(capability)) continue;
    if (!grants.has(role)) grants.set(role, []);
    grants.get(role).push(capability);
  }
  const { grid } = await access.getMatrix(db);
  return roles.map((r) => {
    const caps = r.name === 'admin' ? capabilities.CAP_KEYS.slice() : (grants.get(r.name) || []).sort();
    const isAllNone = Object.values(grid[r.name] || {}).every((level) => level === 'none');
    const isIncomplete = r.name !== 'admin' && (caps.length === 0 || isAllNone);
    let reason = null;
    if (isIncomplete) {
      if (caps.length === 0 && isAllNone) reason = 'No section permissions or capabilities granted';
      else if (caps.length === 0) reason = 'No capabilities granted';
      else reason = 'All sections set to none';
    }
    return {
      ...r,
      created_at: asTime(r.created_at),
      is_system: toBool(r.is_system),
      active: r.active == null || toBool(r.active),
      require_mfa: Number(r.require_mfa) !== 0,
      locked: r.name === 'admin',
      users: holders.get(r.name) || 0,
      caps,
      incomplete: isIncomplete,
      incomplete_reason: reason,
    };
  });
}

// A role's permanent key, from its label: "Site Storekeeper — Matara" → site_storekeeper_matara.
// Never one of the built-in names (it would silently inherit that role's seeded permissions), and
// never an existing role's.
async function newRoleName(db, label) {
  const base = (label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'role').slice(0, 40);
  let name = base;
  for (let i = 2; capabilities.RESERVED_ROLE_NAMES.has(name) || await roleRow(name, db); i++) name = `${base}_${i}`;
  return name;
}

// ---- clearance board ------------------------------------------------------------------------

router.get('/matrix', requireCap('access.manage'), asyncHandler(async (_req, res) => res.json(await access.getMatrix())));

// Set one cell (role × module → level). Admin row is locked (always full).
router.post('/matrix', requireCap('access.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['role', 'module', 'level']);
  const { role, module, level } = req.body;
  access.assertCanSetLevel(req.user, module, level);
  const db = coreDb();
  await db.withTransaction(async (tx) => {
    if (!(await roleRow(role, tx))) bad(400, 'Unknown role');
    const before = (await access.levelsForRoles([role], tx))[module] || 'none';
    await access.setPermission(tx, role, module, level);
    await access.recordAudit({ userId: req.user.id, entity: 'role_permission', action: 'update',
      before: { role, module, level: before }, after: { role, module, level } }, tx);
  });
  res.json(await access.getMatrix(db));
}));

// ---- roles ----------------------------------------------------------------------------------

router.get('/roles', requireCap('access.manage', 'users.manage'), asyncHandler(async (_req, res) => {
  const db = coreDb();
  res.json({ roles: await describeRoles(db), active_admins: (await access.activeAdminIds(db)).length });
}));

router.post('/roles', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const label = clean(req.body.label, 60);
  const description = clean(req.body.description, 300) || null;
  if (!label) bad(400, 'A role needs a name.');
  const db = coreDb();
  const name = await db.withTransaction(async (tx) => {
    await tx.run('LOCK TABLE core.roles IN SHARE ROW EXCLUSIVE MODE');
    if (await tx.get('SELECT 1 x FROM core.roles WHERE LOWER(label) = LOWER(?)', [label])) bad(409, `A role called "${label}" already exists.`);

    // Copying a role: its permissions and clearance, all subject to "only what you hold".
    const from = req.body.clone_from ? String(req.body.clone_from) : null;
    let caps = [];
    let levels = {};
    if (from) {
      if (from === 'admin') bad(400, 'The admin role cannot be copied. Create a role and choose its permissions instead.');
      if (!(await roleRow(from, tx))) bad(404, `No role "${from}" to copy.`);
      caps = await access.capsForRoles([from], tx);
      levels = await access.levelsForRoles([from], tx);
      access.assertCanGrantCaps(req.user, caps);
      for (const [m, lvl] of Object.entries(levels)) access.assertCanSetLevel(req.user, m, lvl);
    }

    if ((!from || req.body.capabilities || req.body.caps) && caps.length) {
      const sodResult = sod.assertNoSodConflicts(caps, req.body.override_reason || req.body.reason);
      if (sodResult?.allowedWithException) {
        await access.recordAudit({ userId: req.user.id, entity: 'sod_governance_exception', action: 'role_create_exception_approved',
          after: { role: label, conflicts: sodResult.conflicts, reason: sodResult.reason } }, tx);
      }
      const sensitive = sod.findSensitiveCapabilities(caps);
      if (sensitive.length) {
        await access.recordAudit({ userId: req.user.id, entity: 'role_security_alert', action: 'sensitive_role_created',
          after: { role: label, sensitive_caps: sensitive } }, tx);
      }
    }

    const name = await newRoleName(tx, label);
    await tx.run('INSERT INTO core.roles (name, label, description, is_system, active, created_at) VALUES (?, ?, ?, FALSE, TRUE, CURRENT_TIMESTAMP)', [name, label, description]);
    // Every capability gets an explicit row, granted or not, so the role's state is on record.
    const granted = new Set(caps);
    for (const c of capabilities.CAP_KEYS) await access.setCapability(tx, name, c, granted.has(c));
    for (const m of permissions.MODULE_KEYS) await access.setPermission(tx, name, m, levels[m] || 'none');
    await access.recordAudit({ userId: req.user.id, entity: 'role', action: 'create',
      after: { name, label, description, clone_from: from, caps } }, tx);
    return name;
  });
  res.status(201).json((await describeRoles(db)).find((r) => r.name === name));
}));

router.patch('/roles/:name', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const role = await roleRow(req.params.name, db);
  if (!role) bad(404, 'Role not found');
  // The admin role is fixed, with one exception: whether it requires two-factor sign-in.
  const keys = Object.keys(req.body || {});
  if (role.name === 'admin' && keys.some((k) => k !== 'require_mfa')) bad(400, 'The admin role cannot be changed.');
  const sets = [];
  const params = [];
  if (req.body.require_mfa !== undefined) {
    const on = !!req.body.require_mfa;
    // Asking for MORE proof at sign-in only tightens things, so whoever manages roles may switch it
    // on. Switching it OFF loosens every holder's sign-in, and is an admin's call.
    if (!on && !access.isAdmin(req.user)) bad(403, 'Only an admin can stop a role requiring two-factor sign-in.');
    if (role.name === 'admin' && !access.isAdmin(req.user)) bad(403, 'Only an admin can change this for the admin role.');
    sets.push('require_mfa = ?'); params.push(on ? 1 : 0);
  }
  if (req.body.label !== undefined) {
    const label = clean(req.body.label, 60);
    if (!label) bad(400, 'A role needs a name.');
    if (await db.get('SELECT 1 x FROM core.roles WHERE LOWER(label) = LOWER(?) AND name <> ?', [label, role.name])) {
      bad(409, `A role called "${label}" already exists.`);
    }
    sets.push('label = ?'); params.push(label);
  }
  if (req.body.description !== undefined) { sets.push('description = ?'); params.push(clean(req.body.description, 300) || null); }
  if (req.body.active !== undefined) {
    const active = !!req.body.active;
    if (!active) {
      // Retiring a role that people still hold would silently strip their access. Move them to
      // another role first — the screen shows how many hold it.
      const holders = Number((await db.get(`SELECT COUNT(*) n FROM core.user_roles ur JOIN core.users u ON u.id = ur.user_id
        WHERE ur.role_id = ? AND u.active = TRUE`, [role.id]))?.n || 0);
      if (holders) bad(409, `${holders} active user(s) still hold this role. Give them another role first.`);
    } else {
      // Reinstating brings back every permission the role holds, so the same "only what you
      // hold" rule applies as when those permissions were first given.
      access.assertCanGrantCaps(req.user, await access.capsForRoles([role.name], db));
    }
    sets.push('active = (? = 1)'); params.push(active ? 1 : 0);
  }
  if (sets.length) await db.run(`UPDATE core.roles SET ${sets.join(', ')} WHERE id = ?`, [...params, role.id]);
  await access.recordAudit({ userId: req.user.id, entity: 'role', entityId: role.id, action: 'update', before: role, after: await roleRow(role.name, db) }, db);
  res.json((await describeRoles(db)).find((r) => r.name === role.name));
}));

// ---- permissions ----------------------------------------------------------------------------

const DOMAINS = [
  { id: 'Operations', name: 'Operations & Execution', icon: '⚙️', description: 'Workshop floor execution, job cards, breakdowns, field work, and daily technician labor' },
  { id: 'Fleet', name: 'Fleet Management', icon: '🚛', description: 'Equipment registry, statutory compliance, lubricant capacities, mechanic trades, and sites' },
  { id: 'Inventory', name: 'Inventory & Warehousing', icon: '📦', description: 'Central & site stores, MRN demands, tool control, bulk oils, and parts catalogue' },
  { id: 'Procurement', name: 'Procurement & Purchasing', icon: '🛒', description: 'Purchase requisitions, supplier orders, Tyre & Battery workflows' },
  { id: 'Analysis', name: 'Analysis & Intelligence', icon: '📊', description: 'Attention cockpit, daily progress, cost teardowns, and executive fleet analytics' },
  { id: 'Admin', name: 'Governance & Administration', icon: '🛡️', description: 'Workshop tenancies, access control profiles, and user credential management' }
];

const serializeCaps = () => capabilities.CAPABILITIES.map(({ key, module, label, needs, section, actvt, domain, dualAuth }) => ({
  key, module, label, needs, section: section || module, actvt: actvt || '02', domain: domain || 'Operations', dualAuth: !!dualAuth
}));

router.get('/capabilities', requireCap('access.manage', 'users.manage'), asyncHandler(async (_req, res) => {
  res.json({
    domains: DOMAINS,
    sections: FUNCTIONAL_SECTIONS,
    capabilities: serializeCaps(),
    modules: permissions.MODULES,
    roles: await describeRoles(),
  });
}));

// ---- 24 Functional Sections across 6 SAP Operational Domains --------------------------------

const FUNCTIONAL_SECTIONS = [
  // DOMAIN 1: OPERATIONS
  {
    id: 'dashboard', name: 'Dashboard & Executive KPIs', icon: '📊', domain: 'Operations',
    description: 'High-level operational overview, pending action counters and fleet KPIs',
    modules: ['dashboard'],
    presets: {
      none: { modules: { dashboard: 'none' }, caps: [] },
      view: { modules: { dashboard: 'view' }, caps: ['dashboard.view'] },
      operator: { modules: { dashboard: 'view' }, caps: ['dashboard.view', 'dashboard.kpi.view'] },
      manager: { modules: { dashboard: 'full' }, caps: ['dashboard.view', 'dashboard.kpi.view', 'dashboard.export'] }
    }
  },
  {
    id: 'jobs', name: 'Job Cards & Work Orders', icon: '📋', domain: 'Operations',
    description: 'Job cards, bay assignments, repair progress, and job closures',
    modules: ['jobs'],
    presets: {
      none: { modules: { jobs: 'none' }, caps: [] },
      view: { modules: { jobs: 'view' }, caps: ['jobs.view'] },
      operator: { modules: { jobs: 'edit' }, caps: ['jobs.view', 'jobs.start', 'jobs.complete', 'jobs.dailywork', 'jobs.parts'] },
      manager: { modules: { jobs: 'full' }, caps: ['jobs.view', 'jobs.create', 'jobs.edit', 'jobs.approve_transport', 'jobs.approve_operations', 'jobs.assign_workshop', 'jobs.start', 'jobs.complete', 'jobs.close', 'jobs.close_on_date', 'jobs.reject', 'jobs.return', 'jobs.reason', 'jobs.dailywork', 'jobs.parts', 'jobs.flat_labour', 'jobs.triage', 'jobs.partial_close', 'jobs.reopen_request', 'jobs.reopen', 'jobs.settings', 'jobs.cost.view', 'jobs.export', 'jobs.view_other_workshops'] }
    }
  },
  {
    id: 'jobrequests', name: 'Job Requests', icon: '📝', domain: 'Operations',
    description: 'Incoming vehicle repair requests from drivers and transport officers',
    modules: ['jobrequests'],
    presets: {
      none: { modules: { jobrequests: 'none' }, caps: [] },
      view: { modules: { jobrequests: 'view' }, caps: ['jobrequests.view'] },
      operator: { modules: { jobrequests: 'edit' }, caps: ['jobrequests.view', 'jobrequests.create', 'jobrequests.edit'] },
      manager: { modules: { jobrequests: 'full' }, caps: ['jobrequests.view', 'jobrequests.create', 'jobrequests.edit', 'jobrequests.certify', 'jobrequests.approve', 'jobrequests.reject', 'jobrequests.delete'] }
    }
  },
  {
    id: 'field', name: 'Field Work & Breakdowns', icon: '🚜', domain: 'Operations',
    description: 'Mobile road assistance, site breakdowns, and field service allowances',
    modules: ['field'],
    presets: {
      none: { modules: { field: 'none' }, caps: [] },
      view: { modules: { field: 'view' }, caps: ['field.view'] },
      operator: { modules: { field: 'edit' }, caps: ['field.view', 'field.create', 'field.edit', 'jobs.breakdown', 'jobs.field'] },
      manager: { modules: { field: 'full' }, caps: ['field.view', 'field.create', 'field.edit', 'field.approve', 'field.export', 'jobs.breakdown', 'jobs.field'] }
    }
  },
  {
    id: 'operations', name: 'Operations & Deployments', icon: '🗺️', domain: 'Operations',
    description: 'Fleet operating sites, carrier dispatches, and machine deployment movements',
    modules: ['operations'],
    presets: {
      none: { modules: { operations: 'none' }, caps: [] },
      view: { modules: { operations: 'view' }, caps: ['operations.view'] },
      operator: { modules: { operations: 'edit' }, caps: ['operations.view', 'operations.dispatch', 'operations.site_change'] },
      manager: { modules: { operations: 'full' }, caps: ['operations.view', 'operations.dispatch', 'operations.site_change', 'operations.export'] }
    }
  },
  {
    id: 'dailywork', name: 'Daily Work & Attendance', icon: '📅', domain: 'Operations',
    description: 'Daily technician labor timesheets, attendance logs, and workday sign-offs',
    modules: ['dailywork'],
    presets: {
      none: { modules: { dailywork: 'none' }, caps: [] },
      view: { modules: { dailywork: 'view' }, caps: ['dailywork.view'] },
      operator: { modules: { dailywork: 'edit' }, caps: ['dailywork.view', 'dailywork.add', 'dailywork.bulk_log', 'attendance.record'] },
      manager: { modules: { dailywork: 'full' }, caps: ['dailywork.view', 'dailywork.add', 'dailywork.edit', 'dailywork.delete', 'dailywork.bulk_log', 'dailywork.export', 'attendance.record', 'attendance.unlock', 'attendance.signoff', 'attendance.settings'] }
    }
  },
  {
    id: 'services', name: 'Service Records & Passports', icon: '🛠️', domain: 'Operations',
    description: 'Preventative maintenance history, scheduled services, and passport certification',
    modules: ['services'],
    presets: {
      none: { modules: { services: 'none' }, caps: [] },
      view: { modules: { services: 'view' }, caps: ['services.view'] },
      operator: { modules: { services: 'edit' }, caps: ['services.view', 'services.create', 'services.edit', 'services.attachments'] },
      manager: { modules: { services: 'full' }, caps: ['services.view', 'services.create', 'services.edit', 'services.checklist.verify', 'services.delete', 'services.attachments', 'services.export'] }
    }
  },
  {
    id: 'service_plan', name: 'Service & Filter Plan', icon: '📈', domain: 'Operations',
    description: 'Interval-based service plans, upcoming service countdowns, and filter kits',
    modules: ['service_plan'],
    presets: {
      none: { modules: { service_plan: 'none' }, caps: [] },
      view: { modules: { service_plan: 'view' }, caps: ['service_plan.view'] },
      operator: { modules: { service_plan: 'edit' }, caps: ['service_plan.view', 'service_plan.manage'] },
      manager: { modules: { service_plan: 'full' }, caps: ['service_plan.view', 'service_plan.manage', 'service_plan.export'] }
    }
  },

  // DOMAIN 2: FLEET MANAGEMENT
  {
    id: 'assets', name: 'Fleet Register & Assets', icon: '🚛', domain: 'Fleet',
    description: 'Heavy machinery, trucks, light vehicles, asset master, and gallery photos',
    modules: ['assets'],
    presets: {
      none: { modules: { assets: 'none' }, caps: [] },
      view: { modules: { assets: 'view' }, caps: ['assets.view'] },
      operator: { modules: { assets: 'edit' }, caps: ['assets.view', 'assets.create', 'assets.edit', 'assets.photo.upload'] },
      manager: { modules: { assets: 'full' }, caps: ['assets.view', 'assets.create', 'assets.edit', 'assets.delete', 'assets.deactivate', 'assets.photo.upload', 'assets.repoint', 'assets.move', 'assets.export'] }
    }
  },
  {
    id: 'vehicle_docs', name: 'Statutory Vehicle Documents', icon: '📜', domain: 'Fleet',
    description: 'Revenue licenses, insurance, eco-tests, fitness certificates, and exemptions',
    modules: ['vehicle_docs'],
    presets: {
      none: { modules: { vehicle_docs: 'none' }, caps: [] },
      view: { modules: { vehicle_docs: 'view' }, caps: ['vehicle_docs.view', 'vehicle_docs.download'] },
      operator: { modules: { vehicle_docs: 'edit' }, caps: ['vehicle_docs.view', 'vehicle_docs.upload', 'vehicle_docs.renew', 'vehicle_docs.download'] },
      manager: { modules: { vehicle_docs: 'full' }, caps: ['vehicle_docs.view', 'vehicle_docs.create', 'vehicle_docs.edit', 'vehicle_docs.delete', 'vehicle_docs.upload', 'vehicle_docs.renew', 'vehicle_docs.verify', 'vehicle_docs.download', 'vehicle_docs.exempt', 'vehicle_docs.export'] }
    }
  },
  {
    id: 'lubricants', name: 'Lubricant Capacities', icon: '🛢️', domain: 'Fleet',
    description: 'OEM fluid capacities, sump, transmission, and hydraulic specifications',
    modules: ['lubricants'],
    presets: {
      none: { modules: { lubricants: 'none' }, caps: [] },
      view: { modules: { lubricants: 'view' }, caps: ['lubricants.view', 'lubricants.export'] },
      operator: { modules: { lubricants: 'edit' }, caps: ['lubricants.view', 'lubricants.create', 'lubricants.edit', 'fleet.capacities.edit'] },
      manager: { modules: { lubricants: 'full' }, caps: ['lubricants.view', 'lubricants.create', 'lubricants.edit', 'fleet.capacities.edit', 'lubricants.delete', 'lubricants.import', 'lubricants.export'] }
    }
  },
  {
    id: 'labour', name: 'Labour Rates & Mechanics', icon: '💼', domain: 'Fleet',
    description: 'Mechanic directory, trade specialties, hourly wages, and charge-out rates',
    modules: ['labour'],
    presets: {
      none: { modules: { labour: 'none' }, caps: [] },
      view: { modules: { labour: 'view' }, caps: ['labour.mechanics.view'] },
      operator: { modules: { labour: 'view' }, caps: ['labour.mechanics.view'] },
      manager: { modules: { labour: 'full' }, caps: ['labour.mechanics.view', 'labour.mechanics.create', 'labour.mechanics.edit', 'labour.mechanics.move', 'labour.mechanics.deactivate', 'labour.rates.view', 'labour.rates.edit'] }
    }
  },
  {
    id: 'projects', name: 'Projects & Sites', icon: '🏗️', domain: 'Fleet',
    description: 'Civil contracts, quarry locations, road schemes, and project yards',
    modules: ['projects'],
    presets: {
      none: { modules: { projects: 'none' }, caps: [] },
      view: { modules: { projects: 'view' }, caps: ['projects.view'] },
      operator: { modules: { projects: 'edit' }, caps: ['projects.view', 'projects.manage'] },
      manager: { modules: { projects: 'full' }, caps: ['projects.view', 'projects.manage', 'projects.close', 'projects.export'] }
    }
  },
  {
    id: 'aliases', name: 'Alias Queue', icon: '🏷️', domain: 'Fleet',
    description: 'Fuzzy resolution queue for non-standard vehicle names and mechanic text',
    modules: ['aliases'],
    presets: {
      none: { modules: { aliases: 'none' }, caps: [] },
      view: { modules: { aliases: 'view' }, caps: ['aliases.view'] },
      operator: { modules: { aliases: 'edit' }, caps: ['aliases.view', 'aliases.vehicle.resolve', 'aliases.mechanic.resolve', 'aliases.allocate'] },
      manager: { modules: { aliases: 'full' }, caps: ['aliases.view', 'aliases.vehicle.resolve', 'aliases.mechanic.resolve', 'aliases.allocate', 'aliases.ignore'] }
    }
  },

  // DOMAIN 3: INVENTORY & WAREHOUSING
  {
    id: 'stores', name: 'Stores & Stock Locations', icon: '📦', domain: 'Inventory',
    description: 'Parts catalogue, multi-store physical hierarchy, bin cards, MRN and GRN ledgers',
    modules: ['stores'],
    presets: {
      none: { modules: { stores: 'none' }, caps: [] },
      view: { modules: { stores: 'view' }, caps: ['stores.view', 'stores.locations.view'] },
      operator: { modules: { stores: 'edit' }, caps: ['stores.view', 'stores.items.create', 'stores.items.edit', 'stores.items.txn', 'stores.mrn.create', 'stores.mrn.edit', 'stores.grn.receive', 'stores.issue', 'stores.stock_issue', 'stores.mtn.edit', 'stores.issue_return', 'stores.stock.count'] },
      manager: { modules: { stores: 'full' }, caps: ['stores.view', 'stores.items.create', 'stores.items.edit', 'stores.items.price', 'stores.items.delete', 'stores.items.txn', 'stores.categories.edit', 'stores.locations.view', 'stores.locations.manage', 'stores.locations.access', 'stores.stock.rebuild', 'stores.stock.levels', 'stores.export', 'stores.mrn.edit', 'stores.mrn.certify', 'stores.mrn.site_authority', 'stores.mrn.approve', 'stores.mrn.reject', 'stores.mrn.amend_settled', 'stores.grn.edit', 'stores.grn.approve', 'stores.grn.reject', 'stores.issue', 'stores.stock_issue', 'stores.min.approve', 'stores.min.reject', 'stores.reorder_mrn', 'stores.mtn.edit', 'stores.mtn.approve', 'stores.mtn.reject', 'stores.issue_return', 'stores.count.approve', 'stores.disposal.edit', 'stores.disposal.approve', 'general.items.edit', 'general.stock.adjust', 'general.items.price'] }
    }
  },
  {
    id: 'tools', name: 'Tools, Toolboxes & Scrap Control', icon: '🧰', domain: 'Inventory',
    description: 'Specialized tools catalogue, mechanic toolboxes, daily logs, and scrap approval',
    modules: ['tools'],
    presets: {
      none: { modules: { tools: 'none' }, caps: [] },
      view: { modules: { tools: 'view' }, caps: ['tools.view'] },
      operator: { modules: { tools: 'edit' }, caps: ['tools.view', 'tools.manage', 'tools.issue', 'tools.damage.report', 'tools.toolbox.audit'] },
      manager: { modules: { tools: 'full' }, caps: ['tools.view', 'tools.manage', 'tools.delete', 'tools.issue', 'tools.damage.report', 'tools.scrap.approve', 'tools.toolbox.audit', 'tools.export'] }
    }
  },
  {
    id: 'oil', name: 'Oil & Bulk Lubricants', icon: '🛢️', domain: 'Inventory',
    description: 'Bulk engine/hydraulic oil barrels, dipstick stock counts, and dispensing logs',
    modules: ['oil'],
    presets: {
      none: { modules: { oil: 'none' }, caps: [] },
      view: { modules: { oil: 'view' }, caps: ['oil.view'] },
      operator: { modules: { oil: 'edit' }, caps: ['oil.view', 'oil.identity.resolve', 'oil.ledger.post', 'oil.count'] },
      manager: { modules: { oil: 'full' }, caps: ['oil.view', 'oil.identity.resolve', 'oil.products.edit', 'oil.prices.edit', 'oil.ledger.post', 'oil.count', 'oil.export'] }
    }
  },
  {
    id: 'batteries', name: 'Batteries Inventory & Pool', icon: '🔋', domain: 'Inventory',
    description: 'Serial-tracked commercial battery pool, warranty logs, voltage tests, and swaps',
    modules: ['batteries'],
    presets: {
      none: { modules: { batteries: 'none' }, caps: [] },
      view: { modules: { batteries: 'view' }, caps: ['batteries.view'] },
      operator: { modules: { batteries: 'edit' }, caps: ['batteries.view', 'batteries.register', 'batteries.photos', 'batteries.event'] },
      manager: { modules: { batteries: 'full' }, caps: ['batteries.view', 'batteries.register', 'batteries.photos', 'batteries.event', 'batteries.scrap', 'batteries.export'] }
    }
  },
  {
    id: 'filters', name: 'Filters Catalogue & Prices', icon: '⚙️', domain: 'Inventory',
    description: 'OEM & replacement air/oil/hydraulic filters catalogue, stock, and pricing',
    modules: ['filters'],
    presets: {
      none: { modules: { filters: 'none' }, caps: [] },
      view: { modules: { filters: 'view' }, caps: ['filters.view'] },
      operator: { modules: { filters: 'edit' }, caps: ['filters.view', 'filters.stock.receive', 'filters.stock.issue'] },
      manager: { modules: { filters: 'full' }, caps: ['filters.view', 'filters.prices.edit', 'filters.stock.edit', 'filters.stock.receive', 'filters.stock.issue', 'filters.export'] }
    }
  },

  // DOMAIN 4: PROCUREMENT & PURCHASING
  {
    id: 'purchasing', name: 'Purchasing & Requisitions', icon: '🛒', domain: 'Procurement',
    description: 'Purchase requests, head office vs local procurement channels, and PO tracking',
    modules: ['purchasing'],
    presets: {
      none: { modules: { purchasing: 'none' }, caps: [] },
      view: { modules: { purchasing: 'view' }, caps: ['purchasing.view'] },
      operator: { modules: { purchasing: 'edit' }, caps: ['purchasing.view', 'purchasing.local'] },
      manager: { modules: { purchasing: 'full' }, caps: ['purchasing.view', 'purchasing.head_office', 'purchasing.local', 'purchasing.all_channels', 'purchasing.po.create', 'purchasing.po.approve', 'purchasing.export'] }
    }
  },
  {
    id: 'tb_requests', name: 'Tyre & Battery Workflows', icon: '🔄', domain: 'Procurement',
    description: 'End-to-end Tyre & Battery requests, purchasing approvals, and GRN receipts',
    modules: ['tb_requests'],
    presets: {
      none: { modules: { tb_requests: 'none' }, caps: [] },
      view: { modules: { tb_requests: 'view' }, caps: ['tb.request.view'] },
      operator: { modules: { tb_requests: 'edit' }, caps: ['tb.request.view', 'tb.request.create', 'tb.purchase.send', 'tb.grn.receive', 'tb.issue.post'] },
      manager: { modules: { tb_requests: 'full' }, caps: ['tb.request.view', 'tb.request.create', 'tb.request.certify', 'tb.purchase.send', 'tb.grn.receive', 'tb.issue.post', 'tb.request.approve', 'tb.specs.edit'] }
    }
  },

  // DOMAIN 5: ANALYSIS & INTELLIGENCE
  {
    id: 'tb_reports', name: 'Tyre & Battery Analytics', icon: '📊', domain: 'Analysis',
    description: 'Tyre and battery life expectancy analytics, scrap ratios, and cost summaries',
    modules: ['tb_reports'],
    presets: {
      none: { modules: { tb_reports: 'none' }, caps: [] },
      view: { modules: { tb_reports: 'view' }, caps: ['tb.reports.view'] },
      operator: { modules: { tb_reports: 'view' }, caps: ['tb.reports.view', 'tb.inspection.record'] },
      manager: { modules: { tb_reports: 'full' }, caps: ['tb.reports.view', 'tb.inspection.record', 'tb.scrap.approve', 'tb.reports.export'] }
    }
  },
  {
    id: 'reports', name: 'Reports & Business Intelligence', icon: '📑', domain: 'Analysis',
    description: 'Needs attention cockpit, daily progress, cost teardown, and analytical reports',
    modules: ['attention', 'daily_progress', 'cost_teardown', 'reports'],
    presets: {
      none: { modules: { attention: 'none', daily_progress: 'none', cost_teardown: 'none', reports: 'none' }, caps: [] },
      view: { modules: { attention: 'view', daily_progress: 'view', cost_teardown: 'view', reports: 'view' }, caps: ['attention.view', 'daily_progress.view', 'cost_teardown.view', 'reports.view'] },
      operator: { modules: { attention: 'view', daily_progress: 'view', cost_teardown: 'view', reports: 'view' }, caps: ['attention.view', 'daily_progress.view', 'cost_teardown.view', 'reports.view', 'reports.daily.notes'] },
      manager: { modules: { attention: 'full', daily_progress: 'full', cost_teardown: 'full', reports: 'full' }, caps: ['attention.view', 'attention.dismiss', 'daily_progress.view', 'daily_progress.export', 'cost_teardown.view', 'cost_teardown.drilldown', 'cost_teardown.export', 'reports.view', 'reports.daily.notes', 'reports.export_excel', 'reports.export_pdf', 'reports.repair_sections.sync'] }
    }
  },

  // DOMAIN 6: GOVERNANCE & ADMINISTRATION
  {
    id: 'access', name: 'Governance, Workshops & Access', icon: '🔐', domain: 'Admin',
    description: 'Workshop multi-tenancy locations, role capability profiles, user accounts, and audit logs',
    modules: ['workshops', 'access', 'users', 'audit_logs'],
    presets: {
      none: { modules: { workshops: 'none', access: 'none', users: 'none', audit_logs: 'none' }, caps: [] },
      view: { modules: { workshops: 'view', access: 'none', users: 'none', audit_logs: 'none' }, caps: ['workshops.view'] },
      operator: { modules: { workshops: 'view', access: 'none', users: 'none', audit_logs: 'none' }, caps: ['workshops.view'] },
      manager: { modules: { workshops: 'full', access: 'full', users: 'full', audit_logs: 'full' }, caps: ['workshops.view', 'workshops.manage', 'workshops.all', 'access.manage', 'users.manage', 'system.status', 'audit.log.view', 'audit.logs.view', 'audit.logs.export'] }
    }
  },

  // DOMAIN 7: FABRICATION, CCOM, FUEL SYSTEM, HIRE & FINAL COSTING (MERGED MODULES)
  {
    id: 'fabrication', name: 'Fabrication & General Works', icon: '⚙️', domain: 'Operations',
    description: 'Fabrication job requests, general engineering cards, drawings, and fabrication costing sheets',
    modules: ['fabrication', 'fabrication_costing'],
    presets: {
      none: { modules: { fabrication: 'none', fabrication_costing: 'none' }, caps: [] },
      view: { modules: { fabrication: 'view', fabrication_costing: 'view' }, caps: ['fabrication.view'] },
      operator: { modules: { fabrication: 'edit', fabrication_costing: 'edit' }, caps: ['fabrication.view', 'fabrication.open_card', 'fabrication.edit', 'fabrication.dailywork', 'fabrication.parts', 'fabrication.drawings', 'fabrication.cost.view', 'fabrication.cost.edit'] },
      manager: { modules: { fabrication: 'full', fabrication_costing: 'full' }, caps: ['fabrication.view', 'fabrication.open_card', 'fabrication.edit', 'fabrication.dailywork', 'fabrication.parts', 'fabrication.drawings', 'fabrication.cost.view', 'fabrication.cost.edit', 'fabrication.cost.approve', 'fabrication.close', 'fabrication.export', 'fabrication.settings', 'fabrication.assign_access'] }
    }
  },
  {
    id: 'outsourcing', name: 'C.COM Outsourced Repairs', icon: '🔧', domain: 'Operations',
    description: 'Outsourced vendor service requests, engineer digital approval, email dispatch, and actual charge posting',
    modules: ['outsourcing'],
    presets: {
      none: { modules: { outsourcing: 'none' }, caps: [] },
      view: { modules: { outsourcing: 'view' }, caps: ['outsourcing.view'] },
      operator: { modules: { outsourcing: 'edit' }, caps: ['outsourcing.view', 'outsourcing.create', 'outsourcing.edit_draft', 'outsourcing.submit', 'outsourcing.send', 'outsourcing.record_progress'] },
      manager: { modules: { outsourcing: 'full' }, caps: ['outsourcing.view', 'outsourcing.create', 'outsourcing.edit_draft', 'outsourcing.submit', 'outsourcing.approve', 'outsourcing.send', 'outsourcing.record_progress', 'outsourcing.verify_completion', 'outsourcing.cost.view', 'outsourcing.cost.post', 'outsourcing.cancel', 'outsourcing.settings'] }
    }
  },
  {
    id: 'master_dashboard', name: 'Master Executive Cockpit', icon: '⚡', domain: 'Operations',
    description: 'Consolidated executive master dashboard across workshop repairs, fuel operations, and machine hire',
    modules: ['master_dashboard'],
    presets: {
      none: { modules: { master_dashboard: 'none' }, caps: [] },
      view: { modules: { master_dashboard: 'view' }, caps: ['master_dashboard.view'] },
      operator: { modules: { master_dashboard: 'view' }, caps: ['master_dashboard.view'] },
      manager: { modules: { master_dashboard: 'full' }, caps: ['master_dashboard.view'] }
    }
  },
  {
    id: 'fuel', name: 'Fuel System, Bowsers & Site Console', icon: '⛽', domain: 'Operations',
    description: 'Transport fuel requests, site pump dispensing, tank deliveries, issue change requests, meter readings, prices, and consumption analytics',
    modules: ['fuel', 'fuel_transport', 'fuel_tanks', 'fuel_readings', 'fuel_prices', 'fuel_reports', 'fuel_alerts'],
    presets: {
      none: { modules: { fuel: 'none', fuel_transport: 'none', fuel_tanks: 'none', fuel_readings: 'none', fuel_prices: 'none', fuel_reports: 'none', fuel_alerts: 'none' }, caps: [] },
      view: { modules: { fuel: 'view', fuel_transport: 'view', fuel_tanks: 'view', fuel_readings: 'view', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view' }, caps: ['fuel.view', 'fuel.transport.view', 'fuel.tanks.view', 'fuel.readings.view', 'fuel.prices.view', 'fuel.reports.view', 'fuel.alerts.view'] },
      operator: { modules: { fuel: 'add', fuel_transport: 'none', fuel_tanks: 'add', fuel_readings: 'none', fuel_prices: 'none', fuel_reports: 'none', fuel_alerts: 'none' }, caps: ['fuel.console.view', 'fuel.issue', 'fuel.tanks.refill', 'fuel.correction.request'] },
      manager: { modules: { fuel: 'full', fuel_transport: 'full', fuel_tanks: 'full', fuel_readings: 'full', fuel_prices: 'full', fuel_reports: 'full', fuel_alerts: 'full' }, caps: ['fuel.view', 'fuel.console.view', 'fuel.all_sites', 'fuel.request', 'fuel.transport.view', 'fuel.transport.request', 'fuel.transport.crosscheck', 'fuel.approve', 'fuel.approve_request', 'fuel.transfer', 'fuel.correction.request', 'fuel.export', 'fuel.tanks.view', 'fuel.tanks.manage', 'fuel.tanks.dip', 'fuel.tanks.refill', 'fuel.readings.view', 'fuel.readings.record', 'fuel.prices.view', 'fuel.prices.manage', 'fuel.reports.view', 'fuel.alerts.view'] }
    }
  },
  {
    id: 'hire', name: 'Machine Hire, Rates & Billing', icon: '📑', domain: 'Fleet',
    description: 'Machine rental bills, Dry/Wet/Fully-Wet rate cards, consumption bands, site allocator, and breakdown deductions',
    modules: ['hire'],
    presets: {
      none: { modules: { hire: 'none' }, caps: [] },
      view: { modules: { hire: 'view' }, caps: ['allocations.view', 'hire.rates.view', 'hire.billing.view'] },
      operator: { modules: { hire: 'edit' }, caps: ['allocations.view', 'allocations.manage', 'hire.rates.view', 'hire.billing.view', 'hire.billing.generate'] },
      manager: { modules: { hire: 'full' }, caps: ['allocations.view', 'allocations.manage', 'hire.rates.view', 'hire.rates.manage', 'hire.billing.view', 'hire.billing.generate', 'hire.billing.finalise', 'hire.billing.export'] }
    }
  },
  {
    id: 'costing', name: 'Final Vehicle Costing P&L', icon: '💰', domain: 'Fleet',
    description: 'Monthly vehicle final costing P&L, hiring revenue ledger, and driver & other operating expenses',
    modules: ['costing'],
    presets: {
      none: { modules: { costing: 'none' }, caps: [] },
      view: { modules: { costing: 'view' }, caps: ['costing.view'] },
      operator: { modules: { costing: 'edit' }, caps: ['costing.view', 'costing.manage'] },
      manager: { modules: { costing: 'full' }, caps: ['costing.view', 'costing.manage'] }
    }
  },
  {
    id: 'finance', name: 'Fleet Profitability & Period Close', icon: '📈', domain: 'Analysis',
    description: 'Consolidated fleet financial contribution, operating margins, and monthly period seal/reopen',
    modules: ['finance'],
    presets: {
      none: { modules: { finance: 'none' }, caps: [] },
      view: { modules: { finance: 'view' }, caps: ['fleet.profitability.view'] },
      operator: { modules: { finance: 'view' }, caps: ['fleet.profitability.view', 'fleet.profitability.view_all'] },
      manager: { modules: { finance: 'full' }, caps: ['fleet.profitability.view', 'fleet.profitability.view_all', 'fleet.profitability.export', 'finance.period.close'] }
    }
  },
  {
    id: 'hydraulic', name: 'Hydraulic Hose Shop & Smart Billing', icon: '🔩', domain: 'Operations',
    description: 'Hydraulic hose invoices, receipts, rate-card stock, bench jobs, labour bills, procurement, and GL ledger',
    modules: ['hydraulic', 'hydraulic_billing', 'hydraulic_inventory', 'hydraulic_jobs', 'hydraulic_labour_bills', 'hydraulic_procurement', 'hydraulic_ledger'],
    presets: {
      none: { modules: { hydraulic: 'none', hydraulic_billing: 'none', hydraulic_inventory: 'none', hydraulic_jobs: 'none', hydraulic_labour_bills: 'none', hydraulic_procurement: 'none', hydraulic_ledger: 'none' }, caps: [] },
      view: { modules: { hydraulic: 'view', hydraulic_billing: 'view', hydraulic_inventory: 'view', hydraulic_jobs: 'view', hydraulic_labour_bills: 'view', hydraulic_procurement: 'view', hydraulic_ledger: 'view' }, caps: ['hydraulic.view', 'hydraulic.invoice.read', 'hydraulic.receipt.read', 'hydraulic.inventory.read', 'hydraulic.journal.read', 'hydraulic.report.operational', 'hydraulic.report.financial', 'hydraulic.labourbill.view'] },
      operator: { modules: { hydraulic: 'edit', hydraulic_billing: 'edit', hydraulic_inventory: 'edit', hydraulic_jobs: 'edit', hydraulic_labour_bills: 'view', hydraulic_procurement: 'none', hydraulic_ledger: 'view' }, caps: ['hydraulic.view', 'hydraulic.invoice.read', 'hydraulic.invoice.create', 'hydraulic.invoice.finalize', 'hydraulic.invoice.revise', 'hydraulic.receipt.read', 'hydraulic.receipt.create', 'hydraulic.refund.request', 'hydraulic.inventory.read', 'hydraulic.inventory.adjust', 'hydraulic.customer.manage', 'hydraulic.job.manage', 'hydraulic.journal.read', 'hydraulic.report.operational', 'hydraulic.report.financial', 'hydraulic.labourbill.view'] },
      manager: { modules: { hydraulic: 'full', hydraulic_billing: 'full', hydraulic_inventory: 'full', hydraulic_jobs: 'full', hydraulic_labour_bills: 'full', hydraulic_procurement: 'full', hydraulic_ledger: 'full' }, caps: ['hydraulic.view', 'hydraulic.invoice.read', 'hydraulic.invoice.create', 'hydraulic.invoice.finalize', 'hydraulic.invoice.revise', 'hydraulic.invoice.cancel', 'hydraulic.invoice.reclassify', 'hydraulic.receipt.read', 'hydraulic.receipt.create', 'hydraulic.receipt.correct', 'hydraulic.refund.request', 'hydraulic.refund.approve', 'hydraulic.refund.execute', 'hydraulic.inventory.read', 'hydraulic.inventory.adjust', 'hydraulic.inventory.cost.view', 'hydraulic.pricing.manage', 'hydraulic.customer.manage', 'hydraulic.supplier.manage', 'hydraulic.job.manage', 'hydraulic.procurement.manage', 'hydraulic.journal.read', 'hydraulic.journal.create', 'hydraulic.journal.reverse', 'hydraulic.period.close', 'hydraulic.period.reopen', 'hydraulic.report.operational', 'hydraulic.report.financial', 'hydraulic.report.export', 'hydraulic.report.reconcile', 'hydraulic.labourbill.view', 'hydraulic.labourbill.approve_om', 'hydraulic.labourbill.admin', 'hydraulic.audit.view'] }
    }
  },
  {
    id: 'running_charts', name: 'Running Charts & Consumption', icon: '📈', domain: 'Operations',
    description: 'Daily running chart Excel/CSV imports, meter/hour corrections, batch sign-off, and consumption audit',
    modules: ['running_charts'],
    presets: {
      none: { modules: { running_charts: 'none' }, caps: [] },
      view: { modules: { running_charts: 'view' }, caps: ['running_charts.view', 'running_charts.export'] },
      operator: { modules: { running_charts: 'edit' }, caps: ['running_charts.view', 'running_charts.import', 'running_charts.correct', 'running_charts.export'] },
      manager: { modules: { running_charts: 'full' }, caps: ['running_charts.view', 'running_charts.import', 'running_charts.correct', 'running_charts.verify', 'running_charts.export'] }
    }
  },
  {
    id: 'attendance', name: 'Attendance & Wages', icon: '✅', domain: 'Operations',
    description: 'Daily mechanic attendance marking, overtime policy settings, workday sign-off, and unlock control',
    modules: ['attendance'],
    presets: {
      none: { modules: { attendance: 'none' }, caps: [] },
      view: { modules: { attendance: 'view' }, caps: [] },
      operator: { modules: { attendance: 'edit' }, caps: ['attendance.record'] },
      manager: { modules: { attendance: 'full' }, caps: ['attendance.record', 'attendance.signoff', 'attendance.unlock', 'attendance.settings'] }
    }
  }
];

router.get('/section-matrix', requireCap('access.manage', 'users.manage'), asyncHandler(async (_req, res) => {
  const db = coreDb();
  res.json({
    domains: DOMAINS,
    sections: FUNCTIONAL_SECTIONS,
    capabilities: serializeCaps(),
    modules: permissions.MODULES,
    roles: await describeRoles(db),
    matrix: await access.getMatrix(db),
  });
}));

router.post('/capabilities', requireCap('access.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['role', 'capability']);
  const db = coreDb();
  const role = await roleRow(req.body.role, db);
  if (!role) bad(404, 'Role not found');
  const granted = !!req.body.granted;
  if (granted) access.assertCanGrantCaps(req.user, [req.body.capability]);
  const prevCaps = await access.capsForRoles([role.name], db);
  const before = prevCaps.includes(req.body.capability);
  if (granted && role.name !== 'admin') {
    const prospective = new Set(prevCaps);
    prospective.add(req.body.capability);
    const sodResult = sod.assertNoSodConflicts(Array.from(prospective), req.body.override_reason || req.body.reason);
    if (sodResult && sodResult.allowedWithException) {
      await access.recordAudit({
        userId: req.user.id,
        entity: 'sod_governance_exception',
        entityId: role.id,
        action: 'role_capability_exception_approved',
        after: { role: role.name, capability: req.body.capability, conflicts: sodResult.conflicts, reason: sodResult.reason },
      }, db);
    }
  }
  await access.setCapability(db, role.name, req.body.capability, granted);
  await access.recordAudit({ userId: req.user.id, entity: 'role_capability', entityId: role.id, action: granted ? 'grant' : 'revoke',
    before: { role: role.name, capability: req.body.capability, granted: before },
    after: { role: role.name, capability: req.body.capability, granted } }, db);
  res.json((await describeRoles(db)).find((r) => r.name === role.name));
}));

router.post('/section-save', requireCap('access.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['role']);
  const db = coreDb();
  const role = await roleRow(req.body.role, db);
  if (!role) bad(404, 'Role not found');
  if (role.name === 'admin') bad(400, 'The admin role holds full access and cannot be changed.');

  const roleName = role.name;
  const modUpdates = req.body.modules || {};
  const capUpdates = req.body.capabilities || {};

  // Check permissions before writing
  for (const [m, lvl] of Object.entries(modUpdates)) {
    access.assertCanSetLevel(req.user, m, lvl);
  }
  const toGrant = Object.entries(capUpdates).filter(([, v]) => !!v).map(([k]) => k);
  if (toGrant.length) {
    access.assertCanGrantCaps(req.user, toGrant);
  }

  // Enforce SoD rules across the role's resulting capability set
  if (Object.keys(capUpdates).length) {
    const currentCaps = await access.capsForRoles([roleName], db);
    const prospective = new Set(currentCaps);
    for (const [capKey, granted] of Object.entries(capUpdates)) {
      if (granted) prospective.add(capKey);
      else prospective.delete(capKey);
    }
    const sodResult = sod.assertNoSodConflicts(Array.from(prospective), req.body.override_reason || req.body.reason);
    if (sodResult && sodResult.allowedWithException) {
      await access.recordAudit({
        userId: req.user.id,
        entity: 'sod_governance_exception',
        entityId: role.id,
        action: 'section_save_exception_approved',
        after: { role: roleName, conflicts: sodResult.conflicts, reason: sodResult.reason },
      }, db);
    }
  }

  await db.withTransaction(async (tx) => {
    const prevLevels = await access.levelsForRoles([roleName], tx);
    const prevCaps = new Set(await access.capsForRoles([roleName], tx));
    // 1. Update module clearance levels
    for (const [m, lvl] of Object.entries(modUpdates)) {
      const before = prevLevels[m] || 'none';
      await access.setPermission(tx, roleName, m, lvl);
      await access.recordAudit({ userId: req.user.id, entity: 'role_permission', action: 'update',
        before: { role: roleName, module: m, level: before },
        after: { role: roleName, module: m, level: lvl } }, tx);
    }

    // 2. Update capabilities
    for (const [capKey, granted] of Object.entries(capUpdates)) {
      const before = prevCaps.has(capKey);
      await access.setCapability(tx, roleName, capKey, !!granted);
      await access.recordAudit({ userId: req.user.id, entity: 'role_capability', entityId: role.id,
        action: granted ? 'grant' : 'revoke',
        before: { role: roleName, capability: capKey, granted: before },
        after: { role: roleName, capability: capKey, granted: !!granted } }, tx);
    }
  });

  res.json({
    role: (await describeRoles(db)).find((r) => r.name === roleName),
    matrix: await access.getMatrix(db),
  });
}));


// ---- Person-by-Person Access Control (WorkshopOne Plan Part B) --------------

async function loadBulkAccessState(db) {
  const today = new Date().toISOString().slice(0, 10);
  const [userRoleRows, rolePermRows, roleCapRows, userPermRows, userCapRows, storeRows, delegRows] = await Promise.all([
    db.all('SELECT ur.user_id, r.id AS role_id, r.name, r.label, COALESCE(r.active, TRUE) AS active FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id ORDER BY r.id'),
    db.all('SELECT role, module, level FROM core.role_permissions'),
    db.all('SELECT role, capability FROM core.role_capabilities WHERE granted = TRUE'),
    db.all('SELECT user_id, section, level FROM core.user_permissions'),
    db.all('SELECT user_id, capability, granted FROM core.user_capabilities'),
    db.all(`SELECT sla.*, sl.name AS store_name, sl.code AS store_code, sl.store_type,
      sl.workshop_id, sl.project_id, sl.active AS store_active
      FROM core.store_location_access sla JOIN core.store_locations sl ON sl.id = sla.store_location_id
      ORDER BY ${storeOrder}`).catch(() => []),
    db.all(`SELECT d.stand_in_id, u.id AS granter_id, u.access_until
      FROM core.stand_in_delegations d JOIN core.users u ON u.id = d.granter_id AND u.active = TRUE
      WHERE d.active = TRUE AND d.revoked_at IS NULL AND d.start_date <= ? AND d.end_date >= ?`, [today, today]).catch(() => []),
  ]);

  const rolesByUser = new Map();
  const activeRolesByUser = new Map();
  for (const r of userRoleRows) {
    const uid = Number(r.user_id);
    if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
    rolesByUser.get(uid).push({ name: r.name, label: r.label });
    if (toBool(r.active)) {
      if (!activeRolesByUser.has(uid)) activeRolesByUser.set(uid, []);
      activeRolesByUser.get(uid).push(r.name);
    }
  }
  const permsByRole = new Map();
  for (const rp of rolePermRows) {
    if (!permsByRole.has(rp.role)) permsByRole.set(rp.role, []);
    permsByRole.get(rp.role).push(rp);
  }
  const capsByRole = new Map();
  for (const rc of roleCapRows) {
    if (!capabilities.isCapability(rc.capability)) continue;
    if (!capsByRole.has(rc.role)) capsByRole.set(rc.role, []);
    capsByRole.get(rc.role).push(rc.capability);
  }
  const permOverridesByUser = new Map();
  for (const up of userPermRows) {
    const uid = Number(up.user_id);
    if (!permOverridesByUser.has(uid)) permOverridesByUser.set(uid, []);
    permOverridesByUser.get(uid).push(up);
  }
  const capOverridesByUser = new Map();
  for (const uc of userCapRows) {
    const uid = Number(uc.user_id);
    if (!capOverridesByUser.has(uid)) capOverridesByUser.set(uid, []);
    capOverridesByUser.get(uid).push(uc);
  }
  const storesByUser = new Map();
  for (const row of storeRows) {
    const out = { ...row, created_at: asTime(row.created_at) };
    for (const key of ['id', 'user_id', 'store_location_id', 'workshop_id', 'project_id', 'store_active', ...storeFlags]) {
      if (Object.hasOwn(out, key)) out[key] = asNum(out[key]);
    }
    const uid = Number(out.user_id);
    if (!storesByUser.has(uid)) storesByUser.set(uid, []);
    storesByUser.get(uid).push(out);
  }
  const grantersByUser = new Map();
  for (const d of delegRows) {
    const sid = Number(d.stand_in_id);
    if (!grantersByUser.has(sid)) grantersByUser.set(sid, []);
    grantersByUser.get(sid).push({ id: Number(d.granter_id), access_until: d.access_until });
  }

  const delegatable = require('../lib/stand_in').DELEGATABLE_CAPS;

  function computeBaseLevels(roleNames) {
    const base = Object.fromEntries(permissions.MODULE_KEYS.map((m) => [m, 'none']));
    for (const rn of roleNames) {
      for (const { module, level } of (permsByRole.get(rn) || [])) {
        if (permissions.rank(level) > permissions.rank(base[module])) base[module] = level;
      }
    }
    return base;
  }

  function computeEffective(u, skipDelegations = false) {
    const uid = Number(u.id);
    const activeRoles = activeRolesByUser.get(uid) || [];
    if (activeRoles.includes('admin')) {
      return {
        caps: capabilities.CAP_KEYS.slice(),
        permissions: Object.fromEntries(permissions.MODULE_KEYS.map((m) => [m, 'full'])),
      };
    }
    const base = computeBaseLevels(activeRoles);
    const overrides = capOverridesByUser.get(uid) || [];
    const levels = permOverridesByUser.get(uid) || [];
    const expired = permissions.isAccessExpired(u);
    if (expired && !overrides.some((r) => toBool(r.granted)) && !levels.some((r) => permissions.rank(r.level) > permissions.rank(base[r.section]))) {
      return { caps: [], permissions: Object.fromEntries(permissions.MODULE_KEYS.map((m) => [m, 'none'])) };
    }
    const caps = new Set();
    for (const rn of activeRoles) {
      for (const c of (capsByRole.get(rn) || [])) caps.add(c);
    }
    for (const { capability, granted } of overrides) {
      if (!capabilities.isCapability(capability)) continue;
      if (!toBool(granted)) caps.delete(capability);
      else if (!expired) caps.add(capability);
    }
    const personal = new Set();
    for (const { section, level } of levels) {
      if (section in base && permissions.LEVELS.includes(level) && (!expired || permissions.rank(level) < permissions.rank(base[section]))) {
        base[section] = level;
        personal.add(section);
      }
    }
    if (!expired && !skipDelegations) {
      for (const g of (grantersByUser.get(uid) || [])) {
        const gg = computeEffective(g, true);
        for (const cap of gg.caps) {
          if (!delegatable.has(cap)) continue;
          caps.add(cap);
          const def = capabilities.get(cap);
          for (const key of [def.section, def.module, def.needs]) {
            if (key in base && !personal.has(key) && permissions.rank(base[key]) < permissions.rank('add')) base[key] = 'add';
          }
        }
      }
    }
    return { caps: [...caps].sort(), permissions: base };
  }

  return {
    rolesByUser,
    activeRolesByUser,
    permOverridesByUser,
    capOverridesByUser,
    storesByUser,
    computeBaseLevels,
    computeEffective,
  };
}

// 1. List all people with effective section permissions, role, site/tank bindings, store assignments, and override counts
router.get('/people', requireCap('access.manage', 'users.manage'), asyncHandler(async (_req, res) => {
  const db = coreDb();
  const [users, allRoles, allProjects, allTanks, allStores, bulk] = await Promise.all([
    db.all(`
      SELECT u.id, u.username, u.full_name, u.active, u.workshop_id AS home_workshop_id,
             u.approval_limit, u.access_until, u.created_at, u.mfa_enabled, w.name AS home_workshop_name,
             u.project_id, p.name AS project_name, p.code AS project_code,
             u.bulk_tank_id, t.name AS bulk_tank_name, t.code AS bulk_tank_code,
             COALESCE(u.hide_stock, 0) AS hide_stock, u.fuel_role
        FROM core.users u
        LEFT JOIN core.workshops w ON w.id = u.workshop_id
        LEFT JOIN core.projects p ON p.id = u.project_id
        LEFT JOIN core.fuel_tanks t ON t.id = u.bulk_tank_id
       ORDER BY u.active DESC, u.username
    `),
    safeAllRoles(db),
    safeProjects(db),
    safeTanks(db),
    listStoreLocations(db),
    loadBulkAccessState(db),
  ]);

  const result = [];
  for (const u of users) {
    const uid = Number(u.id);
    const roles = bulk.rolesByUser.get(uid) || [];
    const permOverrides = bulk.permOverridesByUser.get(uid) || [];
    const capOverrides = bulk.capOverridesByUser.get(uid) || [];
    const uStores = bulk.storesByUser.get(uid) || [];
    const effective = bulk.computeEffective(u);
    const overridesCount = permOverrides.length + capOverrides.length;

    let primaryStoreId = null;
    let primaryStoreName = null;
    const homeWsId = asNum(u.home_workshop_id);
    if (uStores.length > 0) {
      primaryStoreId = uStores[0].store_location_id;
      primaryStoreName = uStores[0].store_name;
    } else if (homeWsId) {
      const matched = allStores.find((s) => s.workshop_id === homeWsId);
      if (matched) { primaryStoreId = matched.id; primaryStoreName = matched.name; }
    }

    result.push({
      id: uid,
      username: u.username,
      full_name: u.full_name,
      active: toBool(u.active),
      mfa_enabled: toBool(u.mfa_enabled),
      created_at: asTime(u.created_at),
      home_workshop_id: homeWsId,
      home_workshop_name: u.home_workshop_name,
      primary_store_id: primaryStoreId,
      primary_store_name: primaryStoreName,
      project_id: asNum(u.project_id),
      project_name: u.project_name,
      project_code: u.project_code,
      bulk_tank_id: u.bulk_tank_id,
      bulk_tank_name: u.bulk_tank_name,
      bulk_tank_code: u.bulk_tank_code,
      hide_stock: toBool(u.hide_stock),
      fuel_role: u.fuel_role,
      store_locations: uStores,
      approval_limit: asNum(u.approval_limit),
      access_until: u.access_until,
      roles,
      overrides_count: overridesCount,
      override_count: overridesCount,
      permissions: effective.permissions,
      user_overrides: Object.fromEntries(permOverrides.map((po) => [po.section, po.level])),
      caps: effective.caps,
    });
  }

  res.json({
    people: result,
    sections: permissions.SECTIONS,
    levels: permissions.LEVELS,
    all_roles: allRoles,
    all_projects: allProjects,
    all_tanks: allTanks,
  });
}));

// 2. Detailed section view for a single user (Role base vs Personal override + Site/Tank scope)
router.get('/people/:id', requireCap('access.manage', 'users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const userId = toInt(req.params.id);
  const u = await db.get(`
    SELECT u.id, u.username, u.full_name, u.active, u.workshop_id AS home_workshop_id,
           u.approval_limit, u.access_until, u.created_at, u.mfa_enabled, w.name AS home_workshop_name,
           u.project_id, p.name AS project_name, p.code AS project_code,
           u.bulk_tank_id, t.name AS bulk_tank_name, t.code AS bulk_tank_code,
           COALESCE(u.hide_stock, 0) AS hide_stock, u.fuel_role
      FROM core.users u
      LEFT JOIN core.workshops w ON w.id = u.workshop_id
      LEFT JOIN core.projects p ON p.id = u.project_id
      LEFT JOIN core.fuel_tanks t ON t.id = u.bulk_tank_id
     WHERE u.id = ?
  `, [userId]);
  if (!u) return res.status(404).json({ error: 'User not found' });

  const [allRoles, allProjects, allTanks, allStores, uStores, roles, activeRoleNames] = await Promise.all([
    safeAllRoles(db),
    safeProjects(db),
    safeTanks(db),
    listStoreLocations(db),
    userStoreLocations(db, userId),
    access.rolesForPerson(userId, db),
    repo.rolesForUser(userId),
  ]);

  let primaryStoreId = null;
  let primaryStoreName = null;
  const homeWsId = asNum(u.home_workshop_id);
  if (uStores.length > 0) {
    primaryStoreId = uStores[0].store_location_id;
    primaryStoreName = uStores[0].store_name;
  } else if (homeWsId) {
    const matched = allStores.find((s) => s.workshop_id === homeWsId);
    if (matched) { primaryStoreId = matched.id; primaryStoreName = matched.name; }
  }

  const userObj = { ...u, id: Number(u.id), roles: activeRoleNames };
  const [userPermRows, userCapRows, roleLevels, roleCapsList, effective] = await Promise.all([
    db.all('SELECT section, level FROM core.user_permissions WHERE user_id = ?', [userId]),
    db.all('SELECT capability, granted FROM core.user_capabilities WHERE user_id = ?', [userId]),
    access.levelsForRoles(activeRoleNames, db),
    access.capsForRoles(activeRoleNames, db),
    getUserAccess(userObj, { includeContext: false }),
  ]);

  const userPermMap = Object.fromEntries(userPermRows.map((r) => [r.section, r.level]));
  const userCapMap = Object.fromEntries(userCapRows.map((r) => [r.capability, toBool(r.granted)]));
  const roleCaps = new Set(roleCapsList);

  const sections = permissions.SECTIONS.map((s) => {
    const roleLevel = activeRoleNames.includes('admin') ? 'full' : (roleLevels[s.key] || 'none');
    const overrideLevel = userPermMap[s.key] !== undefined ? userPermMap[s.key] : null;
    const effectiveLvl = effective.permissions[s.key] || 'none';

    // Include capabilities belonging to this section AND any of its sub-parts (e.g. fuel_tanks, fuel_transport, oil, filters, vehicle_docs, audit_logs)
    const partList = (s.parts || []).map((p) => {
      const pRoleLevel = activeRoleNames.includes('admin') ? 'full' : (roleLevels[p.key] || 'none');
      const pOverride = userPermMap[p.key] !== undefined ? userPermMap[p.key] : null;
      const pEffective = effective.permissions[p.key] || 'none';
      return {
        key: p.key,
        label: p.label,
        role_level: pRoleLevel,
        override_level: pOverride,
        effective_level: pEffective,
        is_override: pOverride !== null && pOverride !== pRoleLevel,
      };
    });
    const sectionKeySet = new Set([s.key, ...partList.map((p) => p.key)]);
    const sectionCaps = capabilities.CAPABILITIES.filter((c) => sectionKeySet.has(c.section || c.module)).map((c) => {
      const roleGranted = activeRoleNames.includes('admin') || roleCaps.has(c.key);
      const overrideGranted = userCapMap[c.key] !== undefined ? userCapMap[c.key] : null;
      let effectiveGranted = roleGranted;
      if (overrideGranted !== null) effectiveGranted = overrideGranted;
      if (activeRoleNames.includes('admin')) effectiveGranted = true;

      return {
        key: c.key,
        label: c.label,
        needs: c.needs,
        part: (c.section || c.module) !== s.key ? (c.section || c.module) : null,
        actvt: c.actvt || '02',
        domain: c.domain || 'Operations',
        dualAuth: !!c.dualAuth,
        role_granted: roleGranted,
        override_granted: overrideGranted,
        effective_granted: effectiveGranted,
        is_override: overrideGranted !== null && overrideGranted !== roleGranted,
      };
    });

    return {
      key: s.key,
      label: s.label,
      icon: s.icon,
      group: s.group,
      description: s.description,
      role_level: roleLevel,
      override_level: overrideLevel,
      effective_level: effectiveLvl,
      origin: overrideLevel !== null ? 'custom' : 'role',
      has_override: overrideLevel !== null,
      is_override: overrideLevel !== null && overrideLevel !== roleLevel,
      parts: partList,
      capabilities: sectionCaps,
    };
  });

  res.json({
    user: {
      id: Number(u.id),
      username: u.username,
      full_name: u.full_name,
      active: toBool(u.active),
      mfa_enabled: toBool(u.mfa_enabled),
      created_at: asTime(u.created_at),
      home_workshop_id: homeWsId,
      home_workshop_name: u.home_workshop_name,
      primary_store_id: primaryStoreId,
      primary_store_name: primaryStoreName,
      store_locations: uStores,
      project_id: asNum(u.project_id),
      project_name: u.project_name,
      project_code: u.project_code,
      bulk_tank_id: u.bulk_tank_id,
      bulk_tank_name: u.bulk_tank_name,
      bulk_tank_code: u.bulk_tank_code,
      hide_stock: toBool(u.hide_stock),
      fuel_role: u.fuel_role,
      approval_limit: asNum(u.approval_limit),
      access_until: u.access_until,
      roles,
    },
    sections,
    all_roles: allRoles,
    all_projects: allProjects,
    all_tanks: allTanks,
    all_capabilities: capabilities.CAPABILITIES.map(({ key, label, module, section, needs }) => ({
      key, label, module, section: section || module, needs,
    })),
    levels: permissions.LEVELS,
  });
}));

// Does a /people/:id/save body change the person's access (as opposed to only their operational
// scope)? The screen always sends approval_limit and access_until, so those count only if they differ.
async function touchesOwnAccess(db, b, userId) {
  const nonEmpty = (o) => o && typeof o === 'object' && Object.keys(o).length > 0;
  if (nonEmpty(b.sections) || nonEmpty(b.permissions) || nonEmpty(b.capabilities) || nonEmpty(b.caps)) return true;
  if (Array.isArray(b.roles)) return true;
  const cur = (await db.get('SELECT approval_limit, access_until FROM core.users WHERE id = ?', [userId])) || {};
  if (b.approval_limit !== undefined) {
    const v = b.approval_limit === '' || b.approval_limit === null ? null : Number(b.approval_limit);
    if (v !== (cur.approval_limit == null ? null : Number(cur.approval_limit))) return true;
  }
  if (b.access_until !== undefined) {
    const v = b.access_until === '' || b.access_until === null ? null : String(b.access_until).trim();
    if (v !== (cur.access_until || null)) return true;
  }
  return false;
}

// 3. Save personal overrides, roles, and site/tank bindings for a specific user
router.post('/people/:id/save', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const userId = toInt(req.params.id);
  const targetUser = await db.get('SELECT id, username FROM core.users WHERE id = ?', [userId]);
  if (!targetUser) return res.status(404).json({ error: 'User not found' });

  // Safety rule: nobody changes their own ACCESS — not even an admin (sections, capabilities,
  // roles, approval limit, access expiry). An admin may still set their own OPERATIONAL scope (site
  // or store, project, fuel tank, fuel role, hide-stock), which grants nothing.
  const isSelf = req.user && Number(req.user.id) === userId;
  const isAdminActor = access.isAdmin(req.user);
  if (isSelf && (!isAdminActor || await touchesOwnAccess(db, req.body || {}, userId))) {
    access.assertNotSelf(req.user, userId);
  }
  await access.assertCanManageUser(req.user, userId, db);

  const b = req.body || {};
  const sectionUpdates = b.sections || b.permissions || {};
  const capUpdates = b.capabilities || b.caps || {};

  // Check section clearance limits
  for (const [sectionKey, lvl] of Object.entries(sectionUpdates)) {
    if (lvl !== null && lvl !== undefined && lvl !== '') {
      if (!permissions.LEVELS.includes(lvl)) return res.status(400).json({ error: `Invalid level ${lvl}` });
      access.assertCanSetLevel(req.user, sectionKey, lvl);
    }
  }

  // Normalize capability updates so string/numeric truthy values ("1", "true", 1) cannot bypass grant & SoD checks
  const normalizedCapUpdates = {};
  for (const [k, val] of Object.entries(capUpdates)) {
    if (val === null || val === undefined || val === '') {
      normalizedCapUpdates[k] = null;
    } else if (val === false || val === 0 || val === '0' || val === 'false') {
      normalizedCapUpdates[k] = false;
    } else {
      normalizedCapUpdates[k] = true;
    }
  }

  // Check capability limits
  const capsToGrant = Object.entries(normalizedCapUpdates)
    .filter(([, val]) => val === true)
    .map(([k]) => k);
  if (capsToGrant.length > 0) {
    access.assertCanGrantCaps(req.user, capsToGrant);
  }

  // Optional Role updates (array of role names or IDs)
  let newRoleRows = null;
  if (Array.isArray(b.roles)) {
    const cleanRoles = b.roles.map((r) => (typeof r === 'object' ? (r.name || r.id) : r)).filter(Boolean);
    newRoleRows = [];
    for (const r of cleanRoles) {
      const row = (typeof r === 'number' || /^\d+$/.test(String(r)))
        ? await db.get('SELECT id, name FROM core.roles WHERE id = ? AND COALESCE(active, TRUE) = TRUE', [Number(r)])
        : await db.get('SELECT id, name FROM core.roles WHERE name = ? AND COALESCE(active, TRUE) = TRUE', [String(r)]);
      if (!row) return res.status(400).json({ error: `Role not found or inactive: ${r}` });
      newRoleRows.push({ id: Number(row.id), name: row.name });
    }

    if (newRoleRows.some((r) => r.name === 'admin') && !isAdminActor) {
      return res.status(403).json({ error: 'Only an Administrator can grant the admin role.' });
    }
    await access.assertCanAssignRoles(req.user, newRoleRows.map((r) => r.name), db);
  }

  // Check Segregation of Duties (SoD) conflict rules unless target user has admin role
  const currentRoles = (await access.rolesForPerson(userId, db)).map((r) => r.name);
  const targetRoles = newRoleRows ? newRoleRows.map((r) => r.name) : currentRoles;
  if (!targetRoles.includes('admin')) {
    const baseCaps = await access.capsForRoles(targetRoles, db);
    const prospectiveCaps = new Set(baseCaps);
    const existingOverrides = await db.all('SELECT capability, granted FROM core.user_capabilities WHERE user_id = ?', [userId]);
    for (const eo of existingOverrides) {
      if (toBool(eo.granted)) prospectiveCaps.add(eo.capability);
      else prospectiveCaps.delete(eo.capability);
    }
    for (const [k, val] of Object.entries(normalizedCapUpdates)) {
      if (val === true) {
        prospectiveCaps.add(k);
      } else if (val === false) {
        prospectiveCaps.delete(k);
      } else if (val === null) {
        if (baseCaps.includes(k)) prospectiveCaps.add(k);
        else prospectiveCaps.delete(k);
      }
    }
    const sodResult = sod.assertNoSodConflicts(Array.from(prospectiveCaps), b.override_reason || b.reason);
    if (sodResult && sodResult.allowedWithException) {
      await access.recordAudit({
        userId: req.user.id,
        entity: 'sod_governance_exception',
        entityId: userId,
        action: 'user_override_exception_approved',
        after: { username: targetUser.username, conflicts: sodResult.conflicts, reason: sodResult.reason },
      }, db);
    }
  }

  await db.withTransaction(async (tx) => {
    // 0. Save role assignments if provided
    if (newRoleRows) {
      // Prevent removing the last admin
      if (currentRoles.includes('admin') && !newRoleRows.some((r) => r.name === 'admin')) {
        await tx.get("SELECT id FROM core.roles WHERE name = 'admin' FOR UPDATE");
        const activeAdmins = await access.activeAdminIds(tx);
        if (activeAdmins.length <= 1 && activeAdmins.includes(userId)) {
          bad(400, 'Cannot remove the admin role from the last active administrator.');
        }
      }
      await tx.run('DELETE FROM core.user_roles WHERE user_id = ?', [userId]);
      for (const r of newRoleRows) {
        await tx.run('INSERT INTO core.user_roles (user_id, role_id) VALUES (?, ?) ON CONFLICT (user_id, role_id) DO NOTHING', [userId, r.id]);
      }
    }

    // 1. Save section overrides
    for (const [sectionKey, lvl] of Object.entries(sectionUpdates)) {
      if (lvl === null || lvl === '' || lvl === undefined) {
        await access.removeUserPermission(tx, userId, sectionKey);
      } else {
        await access.setUserPermission(tx, userId, sectionKey, lvl, req.user.id);
      }
    }

    // 2. Save capability overrides
    for (const [capKey, grantVal] of Object.entries(normalizedCapUpdates)) {
      if (grantVal === null) {
        await access.removeUserCapability(tx, userId, capKey);
      } else {
        await access.setUserCapability(tx, userId, capKey, grantVal, req.user.id);
      }
    }

    // 3. User metadata & Fuel/Site scope updates
    const sets = [];
    const params = [];
    if (b.approval_limit !== undefined) {
      const limit = b.approval_limit === '' || b.approval_limit === null ? null : Number(b.approval_limit);
      sets.push('approval_limit = ?'); params.push(limit != null && !isNaN(limit) ? limit : null);
    }
    if (b.access_until !== undefined) {
      const until = b.access_until === '' || b.access_until === null ? null : String(b.access_until).trim();
      sets.push('access_until = ?'); params.push(until || null);
    }
    if (b.project_id !== undefined) {
      const pid = b.project_id === '' || b.project_id === null ? null : toInt(b.project_id);
      sets.push('project_id = ?'); params.push(pid);
    }
    if (b.bulk_tank_id !== undefined) {
      const tid = b.bulk_tank_id === '' || b.bulk_tank_id === null ? null : String(b.bulk_tank_id).trim();
      sets.push('bulk_tank_id = ?'); params.push(tid || null);
    }
    if (b.hide_stock !== undefined) {
      sets.push('hide_stock = ?'); params.push(b.hide_stock ? 1 : 0);
    }
    if (b.fuel_role !== undefined) {
      const frole = b.fuel_role === '' || b.fuel_role === null ? null : String(b.fuel_role).trim();
      sets.push('fuel_role = ?'); params.push(frole);
    }
    if (b.full_name !== undefined) {
      sets.push('full_name = ?'); params.push(String(b.full_name || '').trim() || null);
    }
    if (b.home_workshop_id !== undefined || b.workshop_id !== undefined) {
      const val = b.home_workshop_id !== undefined ? b.home_workshop_id : b.workshop_id;
      const wsId = val ? toInt(val) : await defaultWorkshopId(tx);
      sets.push('workshop_id = ?'); params.push(wsId);
    }
    if (b.store_location_id !== undefined || b.primary_store_id !== undefined) {
      const storeId = b.store_location_id !== undefined ? b.store_location_id : b.primary_store_id;
      if (storeId) {
        const sid = toInt(storeId);
        let stRow = null;
        try {
          stRow = await tx.get('SELECT id, workshop_id FROM core.store_locations WHERE id = ?', [sid]);
          const existingStores = await userStoreLocations(tx, userId);
          const alreadyAssigned = existingStores.some((s) => Number(s.store_location_id) === sid);
          if (!alreadyAssigned && stRow) {
            await tx.run(`INSERT INTO core.store_location_access
              (user_id, store_location_id, can_view, can_receive, can_issue, can_count, can_request, can_dispatch)
              VALUES (?, ?, (? = 1), (? = 1), (? = 1), (? = 1), (? = 1), (? = 1))
              ON CONFLICT (user_id, store_location_id) DO NOTHING`, [userId, sid, 1, 1, 1, 1, 1, 1]);
            await access.recordAudit({ userId: req.user.id, entity: 'store_location_access', entityId: sid,
              action: 'grant_access', after: { userId, storeLocationId: sid } }, tx);
          }
        } catch (_) {}
        if (b.home_workshop_id === undefined && b.workshop_id === undefined) {
          const wsId = stRow && stRow.workshop_id ? Number(stRow.workshop_id) : await defaultWorkshopId(tx);
          sets.push('workshop_id = ?'); params.push(wsId);
        }
      }
    }
    if (sets.length > 0) {
      await tx.run(`UPDATE core.users SET ${sets.join(', ')} WHERE id = ?`, [...params, userId]);
    }
  });

  await access.recordAudit({
    userId: req.user.id,
    entity: 'user_permission',
    entityId: userId,
    action: 'save_overrides',
    reason: b.reason || null,
    after: { sections: sectionUpdates, capabilities: capUpdates, roles: newRoleRows ? newRoleRows.map((r) => r.name) : undefined },
  }, db);

  res.json({ ok: true, message: `Access saved for ${targetUser.username}` });
}));

// 3b. Bulk Save across All Persons (for All-Persons Access Matrix Grid)
router.post('/people/bulk-save', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const { userIds = [], sections = {}, addRole, removeRole, projectId, bulkTankId, hideStock, presetDomain, presetLevel } = req.body || {};
  const ids = Array.isArray(userIds) ? userIds.map((id) => toInt(id)).filter(Boolean) : [];
  if (!ids.length) return res.status(400).json({ error: 'At least one user must be selected' });

  for (const [secKey, lvl] of Object.entries(sections)) {
    if (lvl !== null && lvl !== '' && lvl !== 'inherit') {
      if (!permissions.LEVELS.includes(lvl)) {
        return res.status(400).json({ error: `Invalid level ${lvl}` });
      }
      access.assertCanSetLevel(req.user, secKey, lvl);
    }
  }
  if (presetDomain && presetLevel && presetLevel !== 'inherit') {
    if (!permissions.LEVELS.includes(presetLevel)) return res.status(400).json({ error: `Invalid level ${presetLevel}` });
    const domainSections = permissions.SECTIONS.filter((s) => presetDomain === 'ALL' || s.group === presetDomain);
    for (const ds of domainSections) access.assertCanSetLevel(req.user, ds.key, presetLevel);
  }
  if (addRole) {
    await access.assertCanAssignRoles(req.user, [String(addRole)], db);
  }
  for (const uid of ids) {
    access.assertNotSelf(req.user, uid);
    await access.assertCanManageUser(req.user, uid, db);
  }

  // Enforce SoD rules before applying bulk role additions across any target user
  const sodExceptions = [];
  if (addRole) {
    for (const uid of ids) {
      const target = await db.get('SELECT id, username FROM core.users WHERE id = ?', [uid]);
      if (!target) continue;
      const curRoles = await repo.rolesForUser(uid, db);
      const nextRoleSet = new Set(curRoles);
      if (String(addRole) !== 'admin' || access.isAdmin(req.user)) nextRoleSet.add(String(addRole));
      if (removeRole && removeRole !== 'admin') nextRoleSet.delete(String(removeRole));
      const nextRoles = Array.from(nextRoleSet);
      if (nextRoles.includes('admin')) continue;
      const baseCaps = await access.capsForRoles(nextRoles, db);
      const prospective = new Set(baseCaps);
      const existingOverrides = await db.all('SELECT capability, granted FROM core.user_capabilities WHERE user_id = ?', [uid]);
      for (const eo of existingOverrides) {
        if (toBool(eo.granted)) prospective.add(eo.capability);
        else prospective.delete(eo.capability);
      }
      const sodResult = sod.assertNoSodConflicts(Array.from(prospective), req.body.override_reason || req.body.reason);
      if (sodResult && sodResult.allowedWithException) {
        sodExceptions.push({ uid, username: target.username, conflicts: sodResult.conflicts, reason: sodResult.reason });
      }
    }
    for (const ex of sodExceptions) {
      await access.recordAudit({
        userId: req.user.id,
        entity: 'sod_governance_exception',
        entityId: ex.uid,
        action: 'bulk_save_exception_approved',
        after: { username: ex.username, addRole, conflicts: ex.conflicts, reason: ex.reason },
      }, db);
    }
  }

  let updated = 0;
  await db.withTransaction(async (tx) => {
    for (const uid of ids) {
      const target = await tx.get('SELECT id, username FROM core.users WHERE id = ?', [uid]);
      if (!target) continue;

      if (addRole) {
        const r = await tx.get('SELECT id, name FROM core.roles WHERE name = ?', [String(addRole)]);
        if (r && (r.name !== 'admin' || access.isAdmin(req.user))) {
          await tx.run('INSERT INTO core.user_roles (user_id, role_id) VALUES (?, ?) ON CONFLICT (user_id, role_id) DO NOTHING', [uid, Number(r.id)]);
        }
      }
      if (removeRole && removeRole !== 'admin') {
        const r = await tx.get('SELECT id FROM core.roles WHERE name = ?', [String(removeRole)]);
        if (r) await tx.run('DELETE FROM core.user_roles WHERE user_id = ? AND role_id = ?', [uid, Number(r.id)]);
      }

      for (const [secKey, lvl] of Object.entries(sections)) {
        if (lvl === null || lvl === '' || lvl === 'inherit') {
          await access.removeUserPermission(tx, uid, secKey);
        } else {
          await access.setUserPermission(tx, uid, secKey, lvl, req.user.id);
        }
      }

      if (presetDomain && presetLevel) {
        const domainSections = permissions.SECTIONS.filter((s) => presetDomain === 'ALL' || s.group === presetDomain);
        for (const ds of domainSections) {
          if (presetLevel === 'inherit') await access.removeUserPermission(tx, uid, ds.key);
          else await access.setUserPermission(tx, uid, ds.key, presetLevel, req.user.id);
        }
      }

      const sets = [];
      const params = [];
      if (projectId !== undefined) {
        sets.push('project_id = ?');
        params.push(projectId === '' || projectId === null ? null : toInt(projectId));
      }
      if (bulkTankId !== undefined) {
        sets.push('bulk_tank_id = ?');
        params.push(bulkTankId === '' || bulkTankId === null ? null : String(bulkTankId));
      }
      if (hideStock !== undefined) {
        sets.push('hide_stock = ?');
        params.push(hideStock ? 1 : 0);
      }
      if (sets.length) {
        await tx.run(`UPDATE core.users SET ${sets.join(', ')} WHERE id = ?`, [...params, uid]);
      }
      updated++;
    }
  });

  await access.recordAudit({
    userId: req.user.id,
    entity: 'user_permission',
    action: 'bulk_save',
    after: { count: updated, userIds: ids, sections, addRole, removeRole, projectId, bulkTankId },
  }, db);

  res.json({ ok: true, updated });
}));

// 4. Reset all personal overrides for user back to role template
router.post('/people/:id/reset', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const userId = toInt(req.params.id);
  const targetUser = await db.get('SELECT id, username FROM core.users WHERE id = ?', [userId]);
  if (!targetUser) return res.status(404).json({ error: 'User not found' });

  access.assertNotSelf(req.user, userId);
  await access.assertCanManageUser(req.user, userId, db);

  await db.withTransaction(async (tx) => {
    await access.clearUserOverrides(tx, userId);
  });

  await access.recordAudit({
    userId: req.user.id,
    entity: 'user_permission',
    entityId: userId,
    action: 'reset_to_role',
    reason: (req.body && req.body.reason) || null,
  }, db);

  res.json({ ok: true, message: `Reset access overrides for ${targetUser.username} to role template.` });
}));

// 5. Copy personal overrides from one person to another
router.post('/people/:id/copy-from', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const targetId = toInt(req.params.id);
  const sourceId = toInt(req.body && req.body.source_user_id);
  if (!sourceId) return res.status(400).json({ error: 'source_user_id is required' });
  if (targetId === sourceId) return res.status(400).json({ error: 'Cannot copy from same person' });

  const targetUser = await db.get('SELECT id, username FROM core.users WHERE id = ?', [targetId]);
  const sourceUser = await db.get('SELECT id, username FROM core.users WHERE id = ?', [sourceId]);
  if (!targetUser) return res.status(404).json({ error: 'Target user not found' });
  if (!sourceUser) return res.status(404).json({ error: 'Source user not found' });

  access.assertNotSelf(req.user, targetId);
  await access.assertCanManageUser(req.user, targetId, db);

  const sourcePerms = await db.all('SELECT section, level FROM core.user_permissions WHERE user_id = ?', [sourceId]);
  const sourceCaps = await db.all('SELECT capability, granted FROM core.user_capabilities WHERE user_id = ?', [sourceId]);
  const includeStores = !(req.body && req.body.include_stores === false);
  const sourceStores = includeStores
    ? await db.all(
        `SELECT store_location_id, can_view, can_receive, can_issue, can_dispatch, can_count, can_request
           FROM core.store_location_access WHERE user_id = ?`,
        [sourceId]
      )
    : [];

  for (const sp of sourcePerms) {
    access.assertCanSetLevel(req.user, sp.section, sp.level);
  }
  const grantedCaps = sourceCaps.filter((sc) => toBool(sc.granted)).map((sc) => sc.capability);
  if (grantedCaps.length > 0) {
    access.assertCanGrantCaps(req.user, grantedCaps);
  }

  // Enforce SoD rules on target user's resulting effective capabilities after copy
  const targetRoles = await repo.rolesForUser(targetId, db);
  if (!targetRoles.includes('admin')) {
    const baseCaps = await access.capsForRoles(targetRoles, db);
    const prospective = new Set(baseCaps);
    for (const sc of sourceCaps) {
      if (toBool(sc.granted)) prospective.add(sc.capability);
      else prospective.delete(sc.capability);
    }
    const sodResult = sod.assertNoSodConflicts(Array.from(prospective), (req.body && (req.body.override_reason || req.body.reason)) || null);
    if (sodResult && sodResult.allowedWithException) {
      await access.recordAudit({
        userId: req.user.id,
        entity: 'sod_governance_exception',
        entityId: targetId,
        action: 'copy_from_exception_approved',
        after: { username: targetUser.username, source_user_id: sourceId, conflicts: sodResult.conflicts, reason: sodResult.reason },
      }, db);
    }
  }

  await db.withTransaction(async (tx) => {
    await access.clearUserOverrides(tx, targetId);
    for (const sp of sourcePerms) {
      await access.setUserPermission(tx, targetId, sp.section, sp.level, req.user.id);
    }
    for (const sc of sourceCaps) {
      await access.setUserCapability(tx, targetId, sc.capability, toBool(sc.granted), req.user.id);
    }
    if (includeStores && sourceStores.length > 0) {
      await tx.run('DELETE FROM core.store_location_access WHERE user_id = ?', [targetId]);
      for (const st of sourceStores) {
        await tx.run(
          `INSERT INTO core.store_location_access
             (user_id, store_location_id, can_view, can_receive, can_issue, can_dispatch, can_count, can_request)
           VALUES (?, ?, (? = 1), (? = 1), (? = 1), (? = 1), (? = 1), (? = 1))`,
          [
            targetId,
            st.store_location_id,
            toBool(st.can_view) ? 1 : 0,
            toBool(st.can_receive) ? 1 : 0,
            toBool(st.can_issue) ? 1 : 0,
            toBool(st.can_dispatch) ? 1 : 0,
            toBool(st.can_count) ? 1 : 0,
            toBool(st.can_request) ? 1 : 0,
          ]
        );
      }
    }
  });

  await access.recordAudit({
    userId: req.user.id,
    entity: 'user_permission',
    entityId: targetId,
    action: 'copy_from',
    reason: (req.body && req.body.reason) || null,
    after: {
      copied_from_user_id: sourceId,
      source_username: sourceUser.username,
      copied_store_locations: sourceStores.length,
    },
  }, db);

  res.json({ ok: true, message: `Copied overrides from ${sourceUser.username} to ${targetUser.username}.` });
}));

// 6. Section audit view: who can access a chosen section
router.get('/sections/:section', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const sectionKey = req.params.section;
  const sectionDef = permissions.SECTIONS.find((s) => s.key === sectionKey);
  if (!sectionDef) return res.status(404).json({ error: 'Unknown section' });

  const [users, bulk] = await Promise.all([
    db.all(`
      SELECT u.id, u.username, u.full_name, u.active, u.approval_limit, u.access_until,
             w.name AS home_workshop_name
        FROM core.users u
        LEFT JOIN core.workshops w ON w.id = u.workshop_id
       WHERE u.active = TRUE
       ORDER BY u.username
    `),
    loadBulkAccessState(db),
  ]);

  const sectionCaps = capabilities.CAPABILITIES.filter((c) => (c.section || c.module) === sectionKey);
  const people = [];
  for (const u of users) {
    const uid = Number(u.id);
    const roles = bulk.rolesByUser.get(uid) || [];
    const activeRoleNames = bulk.activeRolesByUser.get(uid) || [];
    const roleLevels = bulk.computeBaseLevels(activeRoleNames);
    const overrideRow = (bulk.permOverridesByUser.get(uid) || []).find((po) => po.section === sectionKey);
    const effective = bulk.computeEffective(u);

    const roleLevel = activeRoleNames.includes('admin') ? 'full' : (roleLevels[sectionKey] || 'none');
    const effectiveLvl = effective.permissions[sectionKey] || 'none';
    const userEffectiveCaps = new Set(effective.caps);
    const grantedSectionCaps = sectionCaps.filter((c) => userEffectiveCaps.has(c.key)).map((c) => c.key);

    people.push({
      id: uid,
      username: u.username,
      full_name: u.full_name,
      roles,
      workshop: u.home_workshop_name,
      role_level: roleLevel,
      override_level: overrideRow ? overrideRow.level : null,
      effective_level: effectiveLvl,
      is_override: !!overrideRow,
      granted_caps: grantedSectionCaps,
    });
  }

  res.json({ section: sectionDef, people });
}));

// 7. Compare two people or a person vs a role template
router.get('/compare', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const a = req.query.user1 || req.query.a;
  const b = req.query.user2 || req.query.b;
  const user1Id = toInt(a);
  const isRoleB = typeof b === 'string' && b.startsWith('role:');
  const user2Id = !isRoleB ? toInt(b) : null;
  const roleName = req.query.role ? String(req.query.role) : (isRoleB ? b.slice(5) : null);

  if (!user1Id) return res.status(400).json({ error: 'user1 (or a) is required' });
  const u1 = await db.get('SELECT id, username, full_name, approval_limit, access_until FROM core.users WHERE id = ?', [user1Id]);
  if (!u1) return res.status(404).json({ error: 'user1 not found' });
  const u1Roles = await db.all('SELECT r.name, r.label FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [user1Id]);
  const u1ActiveRoles = await repo.rolesForUser(user1Id);
  const u1Access = await getUserAccess({ ...u1, id: Number(u1.id), roles: u1ActiveRoles }, { includeContext: false });
  const u1Perms = u1Access.permissions;
  const u1Caps = new Set(u1Access.caps);

  let target = null;
  let targetPerms = {};
  let targetCaps = new Set();
  let targetType = '';

  if (user2Id) {
    const u2 = await db.get('SELECT id, username, full_name, approval_limit, access_until FROM core.users WHERE id = ?', [user2Id]);
    if (!u2) return res.status(404).json({ error: 'user2 not found' });
    const u2Roles = await db.all('SELECT r.name, r.label FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id WHERE ur.user_id = ?', [user2Id]);
    const u2ActiveRoles = await repo.rolesForUser(user2Id);
    const u2Access = await getUserAccess({ ...u2, id: Number(u2.id), roles: u2ActiveRoles }, { includeContext: false });
    target = { id: Number(u2.id), username: u2.username, full_name: u2.full_name, roles: u2Roles };
    targetPerms = u2Access.permissions;
    targetCaps = new Set(u2Access.caps);
    targetType = 'user';
  } else if (roleName) {
    const r = await roleRow(roleName, db);
    if (!r) return res.status(404).json({ error: 'Role not found' });
    target = { name: r.name, label: r.label };
    targetPerms = await access.levelsForRoles([roleName], db);
    targetCaps = new Set(await access.capsForRoles([roleName], db));
    targetType = 'role';
  } else {
    return res.status(400).json({ error: 'Either user2 or role is required for comparison' });
  }

  const sectionDiffs = [];
  for (const s of permissions.SECTIONS) {
    const l1 = u1Perms[s.key] || 'none';
    const l2 = targetPerms[s.key] || 'none';
    sectionDiffs.push({
      key: s.key,
      label: s.label,
      icon: s.icon,
      user1_level: l1,
      target_level: l2,
      level_a: l1,
      level_b: l2,
      diff: l1 !== l2,
    });
  }

  const capDiffs = [];
  for (const c of capabilities.CAPABILITIES) {
    const has1 = u1Caps.has(c.key);
    const has2 = targetCaps.has(c.key);
    if (has1 !== has2) {
      capDiffs.push({
        key: c.key,
        label: c.label,
        section: c.section || c.module,
        user1_has: has1,
        target_has: has2,
      });
    }
  }

  res.json({
    user1: { id: Number(u1.id), username: u1.username, full_name: u1.full_name, roles: u1Roles },
    target: { type: targetType, ...target },
    sections: sectionDiffs,
    capabilities: capDiffs,
  });
}));

// 8. Access control change history from audit log
router.get('/history', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const limit = Math.min(Math.max(toInt(req.query.limit) || 100, 1), 500);
  const rows = await db.all(`
    SELECT a.id, a.user_id, u.username AS actor_username, a.entity, a.entity_id,
           a.action, a.before_json, a.after_json, a.reason, a.created_at
      FROM core.audit_log a
      LEFT JOIN core.users u ON u.id = a.user_id
     WHERE a.entity IN ('user', 'user_permission', 'user_capability', 'user_workshops', 'store_location_access', 'role_permission', 'role_capability', 'role')
     ORDER BY a.id DESC
     LIMIT ?
  `, [limit]);

  res.json({ history: rows.map(repo.normalizeRow) });
}));

// 9. Compliance Access Matrix Report (People × 22 Sections)
router.get(['/review-report', '/report'], requireCap('access.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const [users, bulk, sessionRows] = await Promise.all([
    db.all(`
      SELECT u.id, u.username, u.full_name, u.active, u.approval_limit, u.access_until,
             u.workshop_id, w.name AS home_workshop_name
        FROM core.users u
        LEFT JOIN core.workshops w ON w.id = u.workshop_id
       ${req.query.all ? '' : 'WHERE u.active = TRUE'}
       ORDER BY u.username
    `),
    loadBulkAccessState(db),
    db.all('SELECT user_id, MAX(COALESCE(last_seen_at, CAST(created_at AS TEXT))) AS last_seen FROM core.sessions GROUP BY user_id').catch(() => []),
  ]);
  const lastSeenByUser = new Map(sessionRows.map((s) => [Number(s.user_id), s.last_seen]));

  const matrix = [];
  for (const u of users) {
    const uid = Number(u.id);
    const roles = bulk.rolesByUser.get(uid) || [];
    const roleNames = roles.map((r) => r.name);
    const activeRoleNames = bulk.activeRolesByUser.get(uid) || [];
    const effective = bulk.computeEffective(u);
    const overrides = (bulk.permOverridesByUser.get(uid) || []).length + (bulk.capOverridesByUser.get(uid) || []).length;
    const storeLocations = bulk.storesByUser.get(uid) || [];

    const perms = effective.permissions;
    const caps = effective.caps;

    let isElevationExpired = false;
    if (u.access_until) {
      const until = new Date(u.access_until);
      isElevationExpired = !isNaN(until.getTime()) && until < new Date();
    }

    const lastSeen = lastSeenByUser.has(uid) ? asTime(lastSeenByUser.get(uid)) : null;
    const sodConflicts = !activeRoleNames.includes('admin') ? sod.findSodConflicts(caps) : [];
    const sensitiveCaps = sod.findSensitiveCapabilities(caps);

    matrix.push({
      id: uid,
      username: u.username,
      full_name: u.full_name,
      active: toBool(u.active),
      roles: roleNames.join(', '),
      role_list: roles,
      workshop: u.home_workshop_name || '',
      approval_limit: asNum(u.approval_limit),
      access_until: u.access_until,
      is_elevation_expired: isElevationExpired,
      has_overrides: overrides > 0,
      overrides_count: overrides,
      caps_count: caps.length,
      store_locations: storeLocations,
      assigned_stores_summary: storeLocations.map((s) => `${s.store_code} (${s.store_name})`).join('; ') || 'None (Default Workshop)',
      sod_conflicts: sodConflicts,
      sod_conflict_count: sodConflicts.length,
      sensitive_capabilities: sensitiveCaps,
      last_seen: lastSeen,
      levels: perms,
    });
  }

  if (req.query.format === 'xlsx' || req.query.format === 'excel') {
    const { sendXlsx } = require('../lib/export');
    const reviewCols = [
      { header: 'Username', key: 'username', width: 16 },
      { header: 'Full Name', key: 'full_name', width: 22 },
      { header: 'Status', key: 'status', width: 10 },
      { header: 'Roles', key: 'roles', width: 22 },
      { header: 'Workshop', key: 'workshop', width: 16 },
      { header: 'Assigned Stores', key: 'assigned_stores', width: 32 },
      { header: 'Last Login / Seen', key: 'last_seen', width: 20 },
      { header: 'Access Until', key: 'access_until', width: 18 },
      { header: 'Elevation Expired?', key: 'elevation_expired', width: 16 },
      { header: 'Overrides Count', key: 'overrides_count', width: 14 },
      { header: 'SoD Conflicts', key: 'sod_conflicts_summary', width: 35 },
      { header: 'Sensitive Capabilities', key: 'sensitive_caps_summary', width: 35 }
    ];
    const reviewRows = matrix.map((m) => ({
      username: m.username,
      full_name: m.full_name || '',
      status: m.active ? 'ACTIVE' : 'INACTIVE',
      roles: m.roles,
      workshop: m.workshop,
      assigned_stores: m.assigned_stores_summary,
      last_seen: m.last_seen || 'Never',
      access_until: m.access_until || 'Indefinite',
      elevation_expired: m.is_elevation_expired ? 'YES (FALLBACK ACTIVE)' : 'NO',
      overrides_count: m.overrides_count,
      sod_conflicts_summary: m.sod_conflicts.map((c) => `[${c.rule.code}] ${c.rule.title}`).join('; ') || 'None',
      sensitive_caps_summary: m.sensitive_capabilities.join(', ') || 'None'
    }));

    const matrixCols = [
      { header: 'Username', key: 'username', width: 16 },
      { header: 'Roles', key: 'roles', width: 20 }
    ];
    for (const s of permissions.SECTIONS) {
      matrixCols.push({ header: s.label, key: s.key, width: 14 });
    }
    const matrixRows = matrix.map((m) => {
      const r = { username: m.username, roles: m.roles };
      for (const [k, v] of Object.entries(m.levels)) {
        r[k] = String(v).toUpperCase();
      }
      return r;
    });

    return sendXlsx(res, 'Access-Governance-Review-Report.xlsx', [
      { name: 'Access Review', columns: reviewCols, rows: reviewRows },
      { name: 'Clearance Matrix', columns: matrixCols, rows: matrixRows }
    ]);
  }

  res.json({
    generated_at: new Date().toISOString(),
    total_users: matrix.length,
    sections: permissions.SECTIONS,
    users: matrix,
    people: matrix
  });
}));

// ---- approval limits (src/lib/approval_limits.js) ------------------------------------------
// The Approval Limits screen (Access Control) reads and saves through these two.

router.get('/approval-limits', requireCap('access.manage'), asyncHandler(async (_req, res) => {
  res.json(await access.approvalScreen());
}));

router.put('/approval-limits', requireCap('access.manage'), asyncHandler(async (req, res) => {
  require_(req.body, ['role', 'kind']);
  const db = coreDb();
  const saved = await access.setApprovalLimit(db, req.user, req.body.role, req.body.kind, req.body.max_amount);
  res.json({ saved, ...await access.approvalScreen(db) });
}));

// ---- stand-in approvals delegation (Step 3b, Decision D9) -------------------

// List delegations (admin sees all, user sees delegations they give or hold)
router.get('/stand-ins', requireAuth, asyncHandler(async (req, res) => {
  const rows = await access.listDelegations(req.user, req.query.limit);
  res.json({ delegations: rows });
}));

// Active delegations right now for the logged-in user (as stand-in or granter)
router.get('/stand-ins/active', requireAuth, asyncHandler(async (req, res) => {
  const [asStandIn, asGranter] = await Promise.all([
    access.activeDelegations(req.user.id, true),
    access.activeDelegations(req.user.id, false),
  ]);
  res.json({
    as_stand_in: asStandIn,
    as_granter: asGranter,
    active_now: asStandIn.length > 0 || asGranter.length > 0,
  });
}));

// Create a new delegation (user for themselves, or admin for anyone)
router.post('/stand-ins', requireAuth, asyncHandler(async (req, res) => {
  require_(req.body, ['granter_id', 'stand_in_id', 'start_date', 'end_date', 'reason']);
  const db = coreDb();
  const created = await db.withTransaction((tx) => access.createDelegation(tx, req.user, req.body));
  res.status(201).json(created);
}));

// Revoke an active delegation early (granter, stand-in, or admin)
router.post('/stand-ins/:id/revoke', requireAuth, asyncHandler(async (req, res) => {
  const db = coreDb();
  const updated = await db.withTransaction((tx) => access.revokeDelegation(tx, req.user, req.params.id, req.body && req.body.reason));
  res.json(updated);
}));

// ---- security & release hardening posture (Stage D) -----------------------------------------
const securityAuditPg = require('../lib/security_audit_pg');

router.get('/security-posture', requireCap('access.manage', 'users.manage'), asyncHandler(async (req, res) => {
  res.json(await securityAuditPg.getSecurityPosturePg(req.user));
}));

router.post('/security-posture/mfa-policy', requireCap('access.manage'), asyncHandler(async (req, res) => {
  const rolesList = Array.isArray(req.body && req.body.roles) ? req.body.roles : [];
  const requireMfa = !!(req.body && req.body.require_mfa);
  const confirmSelfUnenrolled = !!(req.body && req.body.confirm_self_unenrolled);
  try {
    const out = await securityAuditPg.setRolesMfaPolicyPg(req.user, rolesList, requireMfa, { confirmSelfUnenrolled });
    res.json(out);
  } catch (err) {
    if (err && err.status && err.extra) {
      return res.status(err.status).json({ error: err.message, ...err.extra });
    }
    throw err;
  }
}));

router.post('/security-posture/deactivate-users', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const userIds = Array.isArray(req.body && req.body.user_ids) ? req.body.user_ids : [];
  const reason = req.body && req.body.reason;
  res.json(await securityAuditPg.bulkDeactivateUsersPg(req.user, userIds, reason));
}));

router.post('/security-posture/backup-verify', requireCap('access.manage'), asyncHandler(async (req, res) => {
  res.json(await securityAuditPg.runVerifiedPgBackup(req.user));
}));

module.exports = router;
