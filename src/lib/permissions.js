'use strict';

// ===========================================================================
// WorkshopOne Permission Matrix & Person-by-Person Access Control (Plan Part B).
//
// 22 Canonical Sections across 6 Operational Domains.
// 5 Levels: none < view < add < edit < full.
//
// Access Resolution Order:
//   1. Admin role always holds 'full' clearance on every section.
//   2. Temporary access expiration (user.access_until): expired -> 'none'.
//   3. Person-by-person override in `user_permissions`:
//      If an explicit (user_id, section) row exists, this personal level is returned.
//   4. Role starting template:
//      Highest level among user's assigned roles in `role_permissions`.
//
// Enforcement:
//   requireModule(section, neededLevel) gates routers and endpoints.
//   GET/HEAD -> 'view'
//   POST -> 'add'
//   PUT/PATCH/DELETE -> 'edit'
// ===========================================================================

const get = (...args) => require('../db').get(...args);
const all = (...args) => require('../db').all(...args);
const run = (...args) => require('../db').run(...args);

const LEVELS = ['none', 'view', 'add', 'edit', 'full'];
const rank = (lvl) => Math.max(0, LEVELS.indexOf(lvl));
const meets = (have, need) => rank(have) >= rank(need);

// The 22 Canonical Sections (WorkshopOne Plan §B.2)
const SECTIONS = [
  { id: 1, key: 'dashboard', label: 'Dashboard', icon: '📊', group: 'Operations', enforce: true },
  { id: 2, key: 'jobs', label: 'Job Cards', icon: '📋', group: 'Operations', enforce: true, parts: [{ key: 'jobrequests', label: 'Job Requests' }] },
  { id: 3, key: 'field', label: 'Field Work', icon: '🚜', group: 'Operations', enforce: true },
  { id: 4, key: 'operations', label: 'Operations', icon: '🗺️', group: 'Operations', enforce: true },
  { id: 5, key: 'dailywork', label: 'Daily Work', icon: '📅', group: 'Operations', enforce: true },
  { id: 6, key: 'services', label: 'Service Records', icon: '🛠️', group: 'Operations', enforce: true },
  { id: 7, key: 'lubricants', label: 'Lubricant Capacities', icon: '🛢️', group: 'Fleet', enforce: true },
  { id: 8, key: 'assets', label: 'Assets', icon: '🚛', group: 'Fleet', enforce: true, parts: [{ key: 'vehicle_docs', label: 'Vehicle Documents' }] },
  { id: 9, key: 'labour', label: 'Labour Rates', icon: '💼', group: 'Fleet', enforce: true },
  { id: 10, key: 'stores', label: 'Stores', icon: '📦', group: 'Inventory', enforce: true, parts: [{ key: 'oil', label: 'Oil & Lube' }, { key: 'batteries', label: 'Batteries' }, { key: 'filters', label: 'Filters & Prices' }, { key: 'tools', label: 'Tools & Toolboxes' }] },
  { id: 11, key: 'service_plan', label: 'Service & Filter Plan', icon: '📈', group: 'Operations', enforce: true },
  { id: 12, key: 'projects', label: 'Projects', icon: '🏗️', group: 'Fleet', enforce: true },
  { id: 13, key: 'aliases', label: 'Alias Queue', icon: '🏷️', group: 'Fleet', enforce: true },
  { id: 14, key: 'attention', label: 'Needs Attention', icon: '⚠️', group: 'Analysis', enforce: true },
  { id: 15, key: 'daily_progress', label: 'Daily Progress', icon: '📝', group: 'Analysis', enforce: true },
  { id: 16, key: 'cost_teardown', label: 'Cost Teardown', icon: '🔍', group: 'Analysis', enforce: true },
  { id: 17, key: 'purchasing', label: 'Purchasing', icon: '🛒', group: 'Procurement', enforce: true },
  { id: 18, key: 'tb_requests', label: 'Tyre & Battery Requests', icon: '🔄', group: 'Procurement', enforce: true, parts: [{ key: 'tb_request', label: 'T&B Request' }, { key: 'tb_purchase', label: 'T&B Purchase' }, { key: 'tb_grn', label: 'T&B Receive' }, { key: 'tb_issue', label: 'T&B Issue' }] },
  { id: 19, key: 'tb_reports', label: 'Tyre & Battery', icon: '📊', group: 'Analysis', enforce: true },
  { id: 20, key: 'reports', label: 'Reports', icon: '📑', group: 'Analysis', enforce: true },
  { id: 21, key: 'workshops', label: 'Workshops', icon: '🏢', group: 'Admin', enforce: true },
  { id: 22, key: 'access', label: 'Access Control', icon: '🔐', group: 'Admin', enforce: true, parts: [{ key: 'users', label: 'Users & Access' }, { key: 'audit_logs', label: 'User Activity Logs' }] },
  { id: 23, key: 'fabrication', label: 'Fabrication & General Works', icon: '⚙️', group: 'Operations', enforce: true, parts: [{ key: 'fabrication_costing', label: 'Fabrication Costing' }] },
  { id: 24, key: 'master_dashboard', label: 'Master Cockpit', icon: '⚡', group: 'Operations', enforce: true },
  { id: 25, key: 'fuel', label: 'Fuel Operations & Bowsers', icon: '⛽', group: 'Operations', enforce: true, parts: [{ key: 'fuel_transport', label: 'Transport Fuel & Running Chart' }, { key: 'fuel_tanks', label: 'Fuel Tanks & Bowsers' }, { key: 'fuel_readings', label: 'Daily Pump Readings' }, { key: 'fuel_prices', label: 'Fuel Prices & Tariffs' }, { key: 'fuel_reports', label: 'Fuel Efficiency & Norms' }, { key: 'fuel_alerts', label: 'Fuel Discrepancy Alerts' }] },
  { id: 26, key: 'hire', label: 'Machine Hire & Billing', icon: '📑', group: 'Fleet', enforce: true },
  { id: 27, key: 'costing', label: 'Final Vehicle Costing P&L', icon: '💰', group: 'Fleet', enforce: true },
  { id: 28, key: 'finance', label: 'Fleet Profitability', icon: '📊', group: 'Analysis', enforce: true },
  { id: 29, key: 'hydraulic', label: 'Hydraulic Hose Shop', icon: '🔩', group: 'Operations', enforce: true, parts: [{ key: 'hydraulic_billing', label: 'Hydraulic Invoices & Receipts' }, { key: 'hydraulic_inventory', label: 'Hydraulic Stock & Rate Card' }, { key: 'hydraulic_jobs', label: 'Hydraulic Jobs & Profit' }, { key: 'hydraulic_labour_bills', label: 'Hydraulic Labour Bills' }, { key: 'hydraulic_procurement', label: 'Hydraulic Procurement & POs' }, { key: 'hydraulic_ledger', label: 'Hydraulic General Ledger' }] },
  { id: 30, key: 'running_charts', label: 'Running Charts & Consumption', icon: '📈', group: 'Operations', enforce: true },
  { id: 31, key: 'attendance', label: 'Attendance & Wages', icon: '✅', group: 'Operations', enforce: true },
];

const SECTION_KEYS = SECTIONS.map((s) => s.key);

// For backwards compatibility and granular part gating inside sections
const PART_MODULES = [
  { key: 'jobrequests', label: 'Job Requests', enforce: true, parent: 'jobs' },
  { key: 'oil', label: 'Oil & Lube', enforce: true, parent: 'stores' },
  { key: 'batteries', label: 'Batteries', enforce: true, parent: 'stores' },
  { key: 'filters', label: 'Filters & Prices', enforce: true, parent: 'stores' },
  { key: 'tools', label: 'Tools & Toolboxes', enforce: true, parent: 'stores' },
  { key: 'vehicle_docs', label: 'Vehicle Documents', enforce: true, parent: 'assets' },
  { key: 'tb_request', label: 'T&B · Request', enforce: false, parent: 'tb_requests' },
  { key: 'tb_purchase', label: 'T&B · Send to purchase', enforce: false, parent: 'tb_requests' },
  { key: 'tb_grn', label: 'T&B · Receive (GRN)', enforce: false, parent: 'tb_requests' },
  { key: 'tb_issue', label: 'T&B · Issue', enforce: false, parent: 'tb_requests' },
  { key: 'users', label: 'Users & Access', enforce: false, parent: 'access' },
  { key: 'audit_logs', label: 'User Activity Logs', enforce: true, parent: 'access' },
  { key: 'fabrication_costing', label: 'Fabrication Costing', enforce: true, parent: 'fabrication' },
  { key: 'outsourcing', label: 'Outsourced Requests (CCOM)', enforce: true, parent: 'jobs' },
  { key: 'fuel_transport', label: 'Transport Fuel & Running Chart', enforce: true, parent: 'fuel' },
  { key: 'fuel_tanks', label: 'Fuel Tanks & Bowsers', enforce: true, parent: 'fuel' },
  { key: 'fuel_readings', label: 'Daily Pump Readings', enforce: true, parent: 'fuel' },
  { key: 'fuel_prices', label: 'Fuel Prices & Tariffs', enforce: true, parent: 'fuel' },
  { key: 'fuel_reports', label: 'Fuel Efficiency & Norms', enforce: true, parent: 'fuel' },
  { key: 'fuel_alerts', label: 'Fuel Discrepancy Alerts', enforce: true, parent: 'fuel' },
  { key: 'hydraulic_billing', label: 'Hydraulic Invoices & Receipts', enforce: true, parent: 'hydraulic' },
  { key: 'hydraulic_inventory', label: 'Hydraulic Stock & Rate Card', enforce: true, parent: 'hydraulic' },
  { key: 'hydraulic_jobs', label: 'Hydraulic Jobs & Profit', enforce: true, parent: 'hydraulic' },
  { key: 'hydraulic_labour_bills', label: 'Hydraulic Labour Bills', enforce: true, parent: 'hydraulic' },
  { key: 'hydraulic_procurement', label: 'Hydraulic Procurement & POs', enforce: true, parent: 'hydraulic' },
  { key: 'hydraulic_ledger', label: 'Hydraulic General Ledger', enforce: true, parent: 'hydraulic' },
];

const MODULES = [
  ...SECTIONS.map((s) => ({ key: s.key, label: s.label, enforce: s.enforce, group: s.group, icon: s.icon })),
  ...PART_MODULES.map((p) => ({ key: p.key, label: p.label, enforce: p.enforce, parent: p.parent })),
];

const MODULE_KEYS = MODULES.map((m) => m.key);

// Seed policy — mirrors today's effective access across all 28 sections. Admin omitted (always full).
const DEFAULT_MATRIX = {
  storekeeper: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'none', field: 'view', operations: 'view',
    dailywork: 'none', services: 'add', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'none',
    stores: 'full', oil: 'full', batteries: 'full', filters: 'full', tools: 'full', service_plan: 'view',
    projects: 'view', aliases: 'view', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'view', tb_requests: 'edit', tb_request: 'edit', tb_purchase: 'edit', tb_grn: 'edit', tb_issue: 'edit',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none', outsourcing: 'edit',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'edit', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'view'
  },
  main_storekeeper: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'none', field: 'view', operations: 'view',
    dailywork: 'none', services: 'view', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'none',
    stores: 'full', oil: 'full', batteries: 'full', filters: 'full', tools: 'full', service_plan: 'view',
    projects: 'view', aliases: 'view', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'view', tb_requests: 'view', tb_request: 'view', tb_purchase: 'view', tb_grn: 'view', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none', outsourcing: 'edit',
    fuel: 'view', fuel_transport: 'view', fuel_tanks: 'view', fuel_readings: 'view', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'view'
  },
  fabrication_officer: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'view', field: 'none', operations: 'view',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'none',
    stores: 'view', oil: 'view', batteries: 'view', filters: 'view', tools: 'view', service_plan: 'none',
    projects: 'view', aliases: 'none', attention: 'view', daily_progress: 'view', cost_teardown: 'none',
    purchasing: 'none', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'view', workshops: 'none', access: 'none', users: 'none', audit_logs: 'none',
    fabrication: 'full', fabrication_costing: 'full', running_charts: 'none'
  },
  site_storekeeper: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'none', field: 'view', operations: 'view',
    dailywork: 'none', services: 'view', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'none',
    stores: 'edit', oil: 'edit', batteries: 'view', filters: 'edit', tools: 'view', service_plan: 'view',
    projects: 'view', aliases: 'view', attention: 'view', daily_progress: 'view', cost_teardown: 'none',
    purchasing: 'none', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'view', workshops: 'none', access: 'none', users: 'none', audit_logs: 'none',
    fabrication: 'none', fabrication_costing: 'none',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'edit', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'add'
  },
  transport_manager: {
    dashboard: 'view', master_dashboard: 'view', jobs: 'edit', jobrequests: 'edit', field: 'edit', operations: 'edit',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'edit', vehicle_docs: 'edit', labour: 'view',
    stores: 'none', oil: 'none', batteries: 'view', filters: 'view', tools: 'none', service_plan: 'view',
    projects: 'view', aliases: 'view', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'none', tb_requests: 'view', tb_request: 'view', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'view', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'edit', costing: 'view', finance: 'view', running_charts: 'full'
  },
  assistant_transport_manager: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'edit', field: 'view', operations: 'view',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'edit', vehicle_docs: 'edit', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'view', filters: 'view', tools: 'none', service_plan: 'view',
    projects: 'edit', aliases: 'none', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'none', tb_requests: 'view', tb_request: 'view', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'view', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'view', costing: 'none', finance: 'none', running_charts: 'edit'
  },
  transport_assistant_manager: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'edit', field: 'view', operations: 'view',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'edit', vehicle_docs: 'edit', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'view', filters: 'view', tools: 'none', service_plan: 'view',
    projects: 'edit', aliases: 'none', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'none', tb_requests: 'view', tb_request: 'view', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'view', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'view', costing: 'none', finance: 'none', running_charts: 'edit'
  },
  transport_assistant: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'view', jobrequests: 'view', field: 'view', operations: 'view',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'none', filters: 'none', tools: 'none', service_plan: 'view',
    projects: 'view', aliases: 'none', attention: 'view', daily_progress: 'view', cost_teardown: 'none',
    purchasing: 'none', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'view', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'edit'
  },
  operational_manager: {
    dashboard: 'view', master_dashboard: 'full', jobs: 'edit', jobrequests: 'edit', field: 'edit', operations: 'edit',
    dailywork: 'view', attendance: 'full', services: 'edit', lubricants: 'edit', assets: 'edit', vehicle_docs: 'full', labour: 'view',
    stores: 'view', oil: 'view', batteries: 'view', filters: 'view', tools: 'edit', service_plan: 'edit',
    projects: 'edit', aliases: 'view', attention: 'full', daily_progress: 'full', cost_teardown: 'full',
    purchasing: 'full', tb_requests: 'edit', tb_request: 'edit', tb_purchase: 'view', tb_grn: 'view', tb_issue: 'view',
    tb_reports: 'full', reports: 'full', workshops: 'edit', access: 'none', users: 'none',
    fabrication: 'full', fabrication_costing: 'full', outsourcing: 'full',
    fuel: 'full', fuel_transport: 'full', fuel_tanks: 'full', fuel_readings: 'full', fuel_prices: 'full', fuel_reports: 'full', fuel_alerts: 'full',
    hire: 'full', costing: 'full', finance: 'full',
    hydraulic: 'edit', hydraulic_billing: 'view', hydraulic_inventory: 'edit', hydraulic_jobs: 'edit', hydraulic_labour_bills: 'edit', hydraulic_procurement: 'edit', hydraulic_ledger: 'view',
    running_charts: 'full'
  },
  manager: {
    dashboard: 'view', master_dashboard: 'full', jobs: 'edit', jobrequests: 'edit', field: 'edit', operations: 'edit',
    dailywork: 'view', services: 'edit', lubricants: 'edit', assets: 'view', vehicle_docs: 'full', labour: 'view',
    stores: 'view', oil: 'view', batteries: 'view', filters: 'view', tools: 'full', service_plan: 'edit',
    projects: 'view', aliases: 'view', attention: 'full', daily_progress: 'full', cost_teardown: 'full',
    purchasing: 'full', tb_requests: 'edit', tb_request: 'edit', tb_purchase: 'view', tb_grn: 'view', tb_issue: 'view',
    tb_reports: 'full', reports: 'full', workshops: 'edit', access: 'none', users: 'none',
    fabrication: 'full', fabrication_costing: 'full', outsourcing: 'full',
    fuel: 'full', fuel_transport: 'full', fuel_tanks: 'full', fuel_readings: 'full', fuel_prices: 'full', fuel_reports: 'full', fuel_alerts: 'full',
    hire: 'full', costing: 'full', finance: 'full',
    hydraulic: 'full', hydraulic_billing: 'full', hydraulic_inventory: 'full', hydraulic_jobs: 'full', hydraulic_labour_bills: 'edit', hydraulic_procurement: 'full', hydraulic_ledger: 'full',
    running_charts: 'full'
  },
  workshop: {
    dashboard: 'view', master_dashboard: 'none', jobs: 'edit', jobrequests: 'view', field: 'edit', operations: 'view',
    dailywork: 'edit', services: 'edit', lubricants: 'edit', assets: 'view', vehicle_docs: 'edit', labour: 'edit',
    stores: 'view', oil: 'edit', batteries: 'edit', filters: 'full', tools: 'edit', service_plan: 'view',
    projects: 'view', aliases: 'edit', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'none', tb_requests: 'edit', tb_request: 'edit', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none', outsourcing: 'edit',
    fuel: 'edit', fuel_transport: 'edit', fuel_tanks: 'edit', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'none', costing: 'none', finance: 'none',
    hydraulic: 'edit', hydraulic_billing: 'view', hydraulic_inventory: 'view', hydraulic_jobs: 'edit', hydraulic_labour_bills: 'edit', hydraulic_procurement: 'none', hydraulic_ledger: 'none',
    running_charts: 'edit'
  },
  fuel_officer: {
    dashboard: 'view', master_dashboard: 'none', assets: 'view', projects: 'view',
    fuel: 'edit', fuel_transport: 'view', fuel_tanks: 'full', fuel_readings: 'edit', fuel_prices: 'view', fuel_reports: 'view', fuel_alerts: 'view',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'edit'
  },
  pump_operator: {
    dashboard: 'none', master_dashboard: 'none', jobs: 'none', jobrequests: 'none', field: 'none', operations: 'none',
    dailywork: 'none', services: 'none', lubricants: 'none', assets: 'none', vehicle_docs: 'none', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'none', filters: 'none', tools: 'none', service_plan: 'none',
    projects: 'none', aliases: 'none', attention: 'none', daily_progress: 'none', cost_teardown: 'none',
    purchasing: 'none', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'none', workshops: 'none', access: 'none', users: 'none', audit_logs: 'none',
    fabrication: 'none', fabrication_costing: 'none', outsourcing: 'none',
    fuel: 'add', fuel_transport: 'none', fuel_tanks: 'add', fuel_readings: 'none', fuel_prices: 'none', fuel_reports: 'none', fuel_alerts: 'none',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'none'
  },
  fuel_requester: {
    dashboard: 'none', master_dashboard: 'none', jobs: 'none', jobrequests: 'none', field: 'none', operations: 'none',
    dailywork: 'none', services: 'none', lubricants: 'none', assets: 'none', vehicle_docs: 'none', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'none', filters: 'none', tools: 'none', service_plan: 'none',
    projects: 'none', aliases: 'none', attention: 'none', daily_progress: 'none', cost_teardown: 'none',
    purchasing: 'none', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'none', workshops: 'none', access: 'none', users: 'none', audit_logs: 'none',
    fabrication: 'none', fabrication_costing: 'none', outsourcing: 'none',
    fuel: 'none', fuel_transport: 'add', fuel_tanks: 'none', fuel_readings: 'none', fuel_prices: 'none', fuel_reports: 'none', fuel_alerts: 'none',
    hire: 'none', costing: 'none', finance: 'none', running_charts: 'none'
  },
  accountant: {
    dashboard: 'view', master_dashboard: 'view', jobs: 'view', assets: 'view', projects: 'view', stores: 'view',
    reports: 'full', cost_teardown: 'full', purchasing: 'view', outsourcing: 'view',
    fuel: 'view', fuel_transport: 'view', fuel_tanks: 'view', fuel_readings: 'view', fuel_prices: 'edit', fuel_reports: 'full', fuel_alerts: 'view',
    hire: 'full', costing: 'full', finance: 'full',
    hydraulic: 'edit', hydraulic_billing: 'edit', hydraulic_inventory: 'view', hydraulic_jobs: 'view', hydraulic_labour_bills: 'view', hydraulic_procurement: 'view', hydraulic_ledger: 'full',
    running_charts: 'view'
  },
  hydraulic_cashier: {
    dashboard: 'none', master_dashboard: 'none', assets: 'view',
    hydraulic: 'edit', hydraulic_billing: 'edit', hydraulic_inventory: 'edit', hydraulic_jobs: 'edit', hydraulic_labour_bills: 'view', hydraulic_procurement: 'none', hydraulic_ledger: 'view',
    running_charts: 'none'
  },
  hydraulic_ho_accounts: {
    dashboard: 'view', master_dashboard: 'view', assets: 'view',
    hydraulic: 'edit', hydraulic_billing: 'edit', hydraulic_inventory: 'view', hydraulic_jobs: 'view', hydraulic_labour_bills: 'edit', hydraulic_procurement: 'view', hydraulic_ledger: 'full',
    running_charts: 'none'
  },
  hydraulic_ws_accounts: {
    dashboard: 'view', master_dashboard: 'none', assets: 'view',
    hydraulic: 'edit', hydraulic_billing: 'edit', hydraulic_inventory: 'view', hydraulic_jobs: 'edit', hydraulic_labour_bills: 'edit', hydraulic_procurement: 'none', hydraulic_ledger: 'edit',
    running_charts: 'none'
  },
  hydraulic_executive: {
    dashboard: 'view', master_dashboard: 'view', assets: 'view',
    hydraulic: 'view', hydraulic_billing: 'view', hydraulic_inventory: 'view', hydraulic_jobs: 'view', hydraulic_labour_bills: 'view', hydraulic_procurement: 'view', hydraulic_ledger: 'view',
    running_charts: 'none'
  },
  purchase_head_office: {
    dashboard: 'none', jobs: 'none', jobrequests: 'none', field: 'none', operations: 'none',
    dailywork: 'none', services: 'none', lubricants: 'none', assets: 'none', vehicle_docs: 'none', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'none', filters: 'none', tools: 'none', service_plan: 'none',
    projects: 'none', aliases: 'none', attention: 'none', daily_progress: 'none', cost_teardown: 'none',
    purchasing: 'full', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'none', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none', running_charts: 'none'
  },
  purchase_local: {
    dashboard: 'none', jobs: 'none', jobrequests: 'none', field: 'none', operations: 'none',
    dailywork: 'none', services: 'none', lubricants: 'none', assets: 'none', vehicle_docs: 'none', labour: 'none',
    stores: 'none', oil: 'none', batteries: 'none', filters: 'none', tools: 'none', service_plan: 'none',
    projects: 'none', aliases: 'none', attention: 'none', daily_progress: 'none', cost_teardown: 'none',
    purchasing: 'full', tb_requests: 'none', tb_request: 'none', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'none', reports: 'none', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none', running_charts: 'none'
  },
  viewer: {
    dashboard: 'view', jobs: 'view', jobrequests: 'view', field: 'view', operations: 'view',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'view',
    stores: 'view', oil: 'view', batteries: 'view', filters: 'view', tools: 'view', service_plan: 'view',
    projects: 'view', aliases: 'view', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'view', tb_requests: 'view', tb_request: 'view', tb_purchase: 'view', tb_grn: 'view', tb_issue: 'view',
    tb_reports: 'view', reports: 'view', workshops: 'view', access: 'none', users: 'none',
    fabrication: 'none', fabrication_costing: 'none', fuel: 'view', fuel_transport: 'view', running_charts: 'view'
  },
  engineer: {
    dashboard: 'view', jobs: 'edit', jobrequests: 'edit', field: 'edit', operations: 'edit',
    dailywork: 'view', services: 'edit', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'view',
    stores: 'view', oil: 'view', batteries: 'view', filters: 'view', tools: 'edit', service_plan: 'edit',
    projects: 'view', aliases: 'view', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'view', tb_requests: 'view', tb_request: 'view', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'view', access: 'none', users: 'none',
    fabrication: 'view', fabrication_costing: 'view', fuel: 'view', fuel_transport: 'view', running_charts: 'view'
  },
  assistant_engineer: {
    dashboard: 'view', jobs: 'edit', jobrequests: 'edit', field: 'edit', operations: 'view',
    dailywork: 'view', services: 'view', lubricants: 'view', assets: 'view', vehicle_docs: 'view', labour: 'none',
    stores: 'view', oil: 'view', batteries: 'view', filters: 'view', tools: 'view', service_plan: 'view',
    projects: 'view', aliases: 'none', attention: 'view', daily_progress: 'view', cost_teardown: 'view',
    purchasing: 'none', tb_requests: 'view', tb_request: 'view', tb_purchase: 'none', tb_grn: 'none', tb_issue: 'none',
    tb_reports: 'view', reports: 'view', workshops: 'none', access: 'none', users: 'none',
    fabrication: 'view', fabrication_costing: 'view', fuel: 'view', fuel_transport: 'view', running_charts: 'view'
  }
};

// Backfill any missing (role, module) cell from seed policy
function seedDefaults() {
  try {
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('fuel_officer', 'Fuel Officer / Bowser Clerk', 'Manages site fuel dispensing, tank deliveries, dips, and pump readings', 0, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('pump_operator', 'Site Pump Operator', 'Site-locked pump operator: issue fuel against approved requests, add received fuel to assigned tank, view own issue & tank add history, request issue changes from Admin', 1, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('fuel_requester', 'Site Fuel Requester', 'Site-scoped requester: raise transport fuel & running chart requests and track request status', 1, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('accountant', 'Cost Accountant / Finance', 'Financial costing, hire billing, fuel prices, and profitability reports', 0, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('hydraulic_cashier', 'Hydraulic Shop Cashier', 'Hydraulic hose invoicing, receipts, inventory adjustments, and bench jobs (wholesale costs masked)', 0, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('hydraulic_ho_accounts', 'Hydraulic HO Accounts', 'Head Office Accounts approval for hydraulic labour bills, general ledger, and financial reconciliation', 0, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('hydraulic_ws_accounts', 'Hydraulic Workshop Accounts', 'Workshop Accounts settlement/payment of approved hydraulic labour bills and receipts', 0, 1)");
    run("INSERT OR IGNORE INTO roles (name, label, description, is_system, active) VALUES ('hydraulic_executive', 'Hydraulic Executive (DGM / Chairman)', 'Read-only executive oversight across Hydraulic billing, job profit, labour bills, and ledger', 0, 1)");
  } catch (_) {}
  let seeded = 0;
  for (const role of Object.keys(DEFAULT_MATRIX)) {
    for (const mod of MODULE_KEYS) {
      const lvl = DEFAULT_MATRIX[role][mod] || 'none';
      const info = run('INSERT OR IGNORE INTO role_permissions (role, module, level) VALUES (?, ?, ?)', role, mod, lvl);
      if (info.changes) seeded++;
    }
  }
  return { seeded };
}

// Highest level a set of roles has for a module/section. Admin -> full.
function levelForRoles(roles, moduleKey) {
  if (!roles || !roles.length) return 'none';
  if (roles.includes('admin')) return 'full';
  let best = 'none';
  for (const r of roles) {
    const row = get('SELECT level FROM role_permissions WHERE role = ? AND module = ?', r, moduleKey);
    if (row && rank(row.level) > rank(best)) best = row.level;
  }
  return best;
}

function isAccessExpired(user) {
  if (!user || !user.access_until) return false;
  const until = new Date(user.access_until);
  return !isNaN(until.getTime()) && until < new Date();
}

// Effective level for a specific USER (resolves user_permissions override on top of role template)
function effectiveLevel(user, sectionKey) {
  if (!user) return 'none';
  const roles = user.roles || [];
  if (roles.includes('admin')) return 'full';
  if (process.env.DB_CLIENT === 'postgres' || process.env.DATABASE_URL) {
    if (user.permissions && Object.hasOwn(user.permissions, sectionKey)) {
      return user.permissions[sectionKey];
    }
    let best = 'none';
    for (const r of roles) {
      const m = DEFAULT_MATRIX[r] || {};
      const lvl = m[sectionKey] || 'none';
      if (rank(lvl) > rank(best)) best = lvl;
    }
    return best;
  }

  if (isAccessExpired(user)) {
    let hasPositiveElevation = false;
    const baseLevel = levelForRoles(roles, sectionKey);
    if (user.id) {
      try {
        const posCap = get('SELECT 1 FROM user_capabilities WHERE user_id = ? AND granted = 1 LIMIT 1', user.id);
        const permRows = all('SELECT section, level FROM user_permissions WHERE user_id = ?', user.id);
        hasPositiveElevation = !!posCap || permRows.some((r) => rank(r.level) > rank(levelForRoles(roles, r.section)));
        if (!hasPositiveElevation) return 'none';
        const row = permRows.find((r) => r.section === sectionKey);
        if (row && LEVELS.includes(row.level) && rank(row.level) < rank(baseLevel)) {
          return row.level;
        }
        return baseLevel;
      } catch (_) {}
    }
    return 'none';
  }

  // 1. Check user-specific override in user_permissions (only if elevation not expired)
  if (user.id) {
    const row = get('SELECT level FROM user_permissions WHERE user_id = ? AND section = ?', user.id, sectionKey);
    if (row && LEVELS.includes(row.level)) {
      return row.level;
    }
  }

  // 2. Fall back to role template (highest level among user's roles)
  let level = levelForRoles(roles, sectionKey);

  // 3. Step 3b: Stand-in delegated approval clearance (only if not expired)
  // If the user holds delegated capabilities in this section, ensure at least 'add' clearance
  // so the module guard allows approval/certification POST requests.
  if (user.id && !user.skipDelegations) {
    try {
      const standIn = require('./stand_in');
      const dCaps = standIn.delegatedCapsFor(user.id);
      const capabilities = require('./capabilities');
      const hasCapInSection = dCaps.some(cap => {
        const c = capabilities.get(cap);
        return c && (c.section === sectionKey || c.module === sectionKey || c.needs === sectionKey);
      });
      if (hasCapInSection && LEVELS.indexOf(level) < LEVELS.indexOf('add')) {
        level = 'add';
      }
    } catch {}
  }

  return level;
}

// Full effective {section: level} map for a specific user
function effectiveUserPermissions(user) {
  const out = {};
  for (const m of MODULE_KEYS) {
    out[m] = effectiveLevel(user, m);
  }
  return out;
}

// Backwards-compatible roles-only permission map
function userPermissions(roles) {
  const out = {};
  for (const m of MODULE_KEYS) out[m] = levelForRoles(roles, m);
  return out;
}

// Router guard: checks effective user level against neededLevel (defaults by HTTP method)
function requireModule(moduleKey, neededLevel) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.roles && req.user.roles.includes('admin')) return next();

    let need = neededLevel;
    if (!need) {
      const m = req.method;
      if (m === 'GET' || m === 'HEAD') need = 'view';
      else if (m === 'POST') need = 'add';
      else need = 'edit';
    }

    const have = effectiveLevel(req.user, moduleKey);
    if (meets(have, need)) return next();
    return res.status(403).json({ error: `Your account does not have ${need} access to ${moduleKey}` });
  };
}

// Full matrix for the Access Control Roles tab
function getMatrix() {
  const roles = all('SELECT name, label, COALESCE(active, 1) AS active FROM roles ORDER BY COALESCE(active, 1) DESC, id');
  const grid = {};
  for (const r of roles) {
    grid[r.name] = {};
    for (const m of MODULE_KEYS) {
      grid[r.name][m] = r.name === 'admin' ? 'full' : levelForRoles([r.name], m);
    }
  }
  return { sections: SECTIONS, modules: MODULES, levels: LEVELS, roles, grid };
}

function setPermission(role, moduleKey, level) {
  if (role === 'admin') { const e = new Error('Admin always has full access and cannot be changed'); e.status = 400; throw e; }
  if (!MODULE_KEYS.includes(moduleKey)) { const e = new Error('Unknown module ' + moduleKey); e.status = 400; throw e; }
  if (!LEVELS.includes(level)) { const e = new Error('Level must be none/view/add/edit/full'); e.status = 400; throw e; }
  if (!get('SELECT id FROM roles WHERE name = ?', role)) { const e = new Error('Unknown role'); e.status = 400; throw e; }
  run(`INSERT INTO role_permissions (role, module, level) VALUES (?, ?, ?)
       ON CONFLICT(role, module) DO UPDATE SET level = excluded.level`, role, moduleKey, level);
  return getMatrix();
}

function setUserPermission(userId, section, level) {
  if (!MODULE_KEYS.includes(section)) { const e = new Error('Unknown section ' + section); e.status = 400; throw e; }
  if (!LEVELS.includes(level)) { const e = new Error('Level must be none/view/add/edit/full'); e.status = 400; throw e; }
  run(`INSERT INTO user_permissions (user_id, section, level, updated_at) VALUES (?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, section) DO UPDATE SET level = excluded.level, updated_at = excluded.updated_at`,
    userId, section, level);
}

function removeUserPermission(userId, section) {
  run('DELETE FROM user_permissions WHERE user_id = ? AND section = ?', userId, section);
}

function clearUserPermissions(userId) {
  run('DELETE FROM user_permissions WHERE user_id = ?', userId);
}

// ---------------------------------------------------------------------------
// The access helpers main's Part 1/2 built, over this branch's primitives.
//
// Both lineages implemented the same design -- five levels, a role template with a per-person
// override -- and this branch's version is the base here. What main had that this did not is a
// finer-grained guard vocabulary: requireView and reaches take SEVERAL switches and pass if any
// one of them opens, which requireModule cannot say. Nine files main wrote use it. Rewriting
// those call sites into requireModule would quietly coarsen them (a route opened by "field OR
// jobs" would become one or the other), so the helpers are provided here instead and the routes
// keep their meaning.
// ---------------------------------------------------------------------------

/** The level a request implies: reading needs view, creating needs add, anything else edit. */
const needFor = (method) => (method === 'GET' || method === 'HEAD' ? 'view' : (method === 'POST' ? 'add' : 'edit'));

/** One person's level on one switch. */
const levelFor = (user, sectionKey) => effectiveLevel(user, sectionKey);

/** Every switch's level for one person. */
const userLevels = (user) => effectiveUserPermissions(user);

/** Does this person reach ANY of these switches at this level? An admin always does. */
function reaches(user, keys, need = 'view') {
  if (!user) return false;
  if (user.roles && user.roles.includes('admin')) return true;
  return (Array.isArray(keys) ? keys : [keys]).some((k) => meets(effectiveLevel(user, k), need));
}

/** Router guard for a section that any one of several switches opens. */
function requireView(...keys) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (reaches(req.user, keys)) return next();
    return res.status(403).json({ error: `Your account has no view access to ${keys.join(' or ')}` });
  };
}

/** A person's own level on a switch; null or '' drops them back to what their roles give. */
function setPersonal(userId, sectionKey, level) {
  if (level === null || level === undefined || level === '') return removeUserPermission(userId, sectionKey);
  return setUserPermission(userId, sectionKey, level);
}

// A section split off an older shared switch starts at that switch's level. The sections here were
// written as their own from the start and carry no `from`, so SPLIT is empty and this does
// nothing -- it stays because src/db/index.js calls it on every migrate.
const SPLIT = MODULES.filter((m) => m.from).map((m) => [m.key, m.from]);
function splitSections() {
  let copied = 0;
  for (const [key, from] of SPLIT) {
    copied += run(`INSERT OR IGNORE INTO role_permissions (role, module, level)
                   SELECT role, ?, level FROM role_permissions WHERE module = ?`, key, from).changes;
  }
  return { copied };
}

module.exports = {
  LEVELS, SECTIONS, SECTION_KEYS, MODULES, MODULE_KEYS, DEFAULT_MATRIX, rank, meets,
  seedDefaults, levelForRoles, effectiveLevel, effectiveUserPermissions, userPermissions,
  isAccessExpired, requireModule, getMatrix, setPermission, setUserPermission, removeUserPermission, clearUserPermissions,
  // main's helpers, implemented above over the same primitives
  needFor, levelFor, userLevels, reaches, requireView, setPersonal, SPLIT, splitSections,
};
