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

// Pure permission matrix catalog & evaluators (PostgreSQL 16+ persistence lives in src/lib/access_async.js).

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

// Highest default level a set of roles has for a module/section. Admin -> full.
function levelForRoles(roles, moduleKey) {
  if (!roles || !roles.length) return 'none';
  if (roles.includes('admin')) return 'full';
  let best = 'none';
  for (const r of roles) {
    const m = DEFAULT_MATRIX[r] || {};
    const lvl = m[moduleKey] || 'none';
    if (rank(lvl) > rank(best)) best = lvl;
  }
  return best;
}

function isAccessExpired(user) {
  if (!user || !user.access_until) return false;
  const until = new Date(user.access_until);
  return !isNaN(until.getTime()) && until < new Date();
}

// Effective level for a hydrated PostgreSQL user (user.permissions resolved by authRepo)
function effectiveLevel(user, sectionKey) {
  if (!user) return 'none';
  const roles = user.roles || [];
  if (roles.includes('admin')) return 'full';
  if (user.permissions && Object.hasOwn(user.permissions, sectionKey)) {
    return user.permissions[sectionKey];
  }
  if (isAccessExpired(user)) return 'none';
  return levelForRoles(roles, sectionKey);
}

function effectiveUserPermissions(user) {
  const out = {};
  for (const m of MODULE_KEYS) {
    out[m] = effectiveLevel(user, m);
  }
  return out;
}

function userPermissions(roles) {
  const out = {};
  for (const m of MODULE_KEYS) out[m] = levelForRoles(roles, m);
  return out;
}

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

const needFor = (method) => (method === 'GET' || method === 'HEAD' ? 'view' : (method === 'POST' ? 'add' : 'edit'));
const levelFor = (user, sectionKey) => effectiveLevel(user, sectionKey);
const userLevels = (user) => effectiveUserPermissions(user);

function reaches(user, keys, need = 'view') {
  if (!user) return false;
  if (user.roles && user.roles.includes('admin')) return true;
  return (Array.isArray(keys) ? keys : [keys]).some((k) => meets(effectiveLevel(user, k), need));
}

function requireView(...keys) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (reaches(req.user, keys)) return next();
    return res.status(403).json({ error: `Your account has no view access to ${keys.join(' or ')}` });
  };
}

const SPLIT = MODULES.filter((m) => m.from).map((m) => [m.key, m.from]);

module.exports = {
  LEVELS, SECTIONS, SECTION_KEYS, MODULES, MODULE_KEYS, DEFAULT_MATRIX, rank, meets,
  levelForRoles, effectiveLevel, effectiveUserPermissions, userPermissions,
  isAccessExpired, requireModule,
  needFor, levelFor, userLevels, reaches, requireView, SPLIT,
};
