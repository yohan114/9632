'use strict';

/**
 * Migration 092 — Permission Audit & MTN Tenancy Remediations
 *
 * Idempotent one-time backfill for existing databases (gated by settings key
 * `migration_092_perm_remediation_done`, so later admin overrides are never overwritten):
 *
 *   1. Store grants: ensure storekeepers (`storekeeper`, `main_storekeeper`, `site_storekeeper`)
 *      with store_location_access have `can_dispatch = 1`, and ensure `bandula_b` holds both
 *      central stores (MAIN-STORES + MAIN-WORKSHOP) matching `Priyankara`.
 *   2. Restore `tools` module levels in `role_permissions` where stuck at `none`.
 *   3. Upgrade `main_storekeeper` inventory sections (`stores`, `oil`, `batteries`, `filters`,
 *      `tools`) from `view`/`none` to `full` (preserving T&B SoD: `tb_issue = none`).
 *   4. Upgrade `storekeeper` `services` from `view` to `add` (log only, no edit/delete).
 *   5. Backfill missing baseline capabilities for `transport_assistant_manager`, `engineer`,
 *      `assistant_engineer`, and `storekeeper` (`services.create`).
 *   6. Ensure users with explicit `user_permissions` `services IN ('add','edit','full')` hold
 *      `services.create = 1` in `user_capabilities`.
 */

const ROLE_TOOLS_RESTORE = {
  storekeeper: 'full',
  main_storekeeper: 'full',
  manager: 'full',
  operational_manager: 'edit',
  workshop: 'edit',
  site_storekeeper: 'view',
  engineer: 'view',
  assistant_engineer: 'view',
  viewer: 'view',
};

const ROLE_CAPS_BACKFILL = {
  transport_assistant_manager: [
    'dashboard.view',
    'assets.view',
    'jobs.view',
    'jobs.create',
    'jobs.edit',
    'jobrequests.view',
    'field.view',
    'operations.view',
    'projects.view',
    'services.view',
    'tb.reports.view',
    'tb.request.view',
    'reports.view',
    'stores.locations.view',
    'vehicle_docs.view',
    'vehicle_docs.create',
    'vehicle_docs.edit',
    'vehicle_docs.upload',
    'vehicle_docs.renew',
    'vehicle_docs.verify',
    'vehicle_docs.download',
    'vehicle_docs.export',
  ],
  engineer: [
    'dashboard.view',
    'jobs.view',
    'jobs.create',
    'jobs.edit',
    'jobrequests.view',
    'field.view',
    'operations.view',
    'dailywork.view',
    'services.view',
    'services.create',
    'services.edit',
    'services.checklist.verify',
    'service_plan.view',
    'lubricants.view',
    'assets.view',
    'stores.view',
    'stores.locations.view',
    'projects.view',
    'tb.reports.view',
    'reports.view',
  ],
  assistant_engineer: [
    'dashboard.view',
    'jobs.view',
    'jobrequests.view',
    'field.view',
    'operations.view',
    'dailywork.view',
    'services.view',
    'service_plan.view',
    'lubricants.view',
    'assets.view',
    'stores.view',
    'stores.locations.view',
    'projects.view',
    'tb.reports.view',
    'reports.view',
  ],
  storekeeper: [
    'services.create',
  ],
};

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function runMigration(db) {
  const stats = {
    dispatchFixed: 0,
    bandulaCentralAdded: 0,
    toolsRestored: 0,
    mainStoreUpgraded: 0,
    storekeeperServicesUpdated: 0,
    roleCapsBackfilled: 0,
    userServiceCapsSynced: 0,
  };

  if (!hasTable(db, 'roles')) return { skipped: true, ...stats };

  const apply = db.transaction(() => {
    // 1a. Ensure storekeepers assigned to physical stores can dispatch MTNs
    if (hasTable(db, 'store_location_access') && hasTable(db, 'user_roles')) {
      const r = db.prepare(`
        UPDATE store_location_access
           SET can_dispatch = 1
         WHERE can_dispatch = 0
           AND user_id IN (
             SELECT ur.user_id
               FROM user_roles ur
               JOIN roles r ON r.id = ur.role_id
              WHERE r.name IN ('storekeeper', 'main_storekeeper', 'site_storekeeper')
           )
      `).run();
      stats.dispatchFixed = r.changes;

      // 1b. Ensure bandula_b has full central store access (MAIN-STORES + MAIN-WORKSHOP) matching Priyankara
      if (hasTable(db, 'users') && hasTable(db, 'store_locations')) {
        const bandula = db.prepare("SELECT id FROM users WHERE username = 'bandula_b'").get();
        if (bandula) {
          const centralStores = db.prepare(
            "SELECT id FROM store_locations WHERE code IN ('MAIN-STORES', 'MAIN-WORKSHOP') AND COALESCE(active, 1) = 1"
          ).all();
          const upsertStore = db.prepare(`
            INSERT INTO store_location_access
              (user_id, store_location_id, can_view, can_receive, can_issue, can_dispatch, can_count, can_request)
            VALUES (?, ?, 1, 1, 1, 1, 1, 1)
            ON CONFLICT(user_id, store_location_id) DO UPDATE SET
              can_view = 1, can_receive = 1, can_issue = 1, can_dispatch = 1, can_count = 1, can_request = 1
          `);
          for (const st of centralStores) {
            const res = upsertStore.run(bandula.id, st.id);
            stats.bandulaCentralAdded += res.changes;
          }
        }
      }
    }

    // 2. Restore `tools` module permissions where stuck at 'none'
    if (hasTable(db, 'role_permissions')) {
      const roleExists = db.prepare('SELECT 1 FROM roles WHERE name = ?');
      const getPerm = db.prepare('SELECT level FROM role_permissions WHERE role = ? AND module = ?');
      const setPerm = db.prepare('INSERT OR REPLACE INTO role_permissions (role, module, level) VALUES (?, ?, ?)');

      for (const [role, targetLevel] of Object.entries(ROLE_TOOLS_RESTORE)) {
        if (!roleExists.get(role)) continue;
        const cur = getPerm.get(role, 'tools');
        if (!cur || cur.level === 'none') {
          setPerm.run(role, 'tools', targetLevel);
          stats.toolsRestored++;
        }
      }

      // 3. Upgrade main_storekeeper inventory sections to 'full'
      if (roleExists.get('main_storekeeper')) {
        for (const mod of ['stores', 'oil', 'batteries', 'filters', 'tools']) {
          const cur = getPerm.get('main_storekeeper', mod);
          if (!cur || cur.level === 'none' || cur.level === 'view') {
            setPerm.run('main_storekeeper', mod, 'full');
            stats.mainStoreUpgraded++;
          }
        }
      }

      // 4. Align storekeeper services default from 'view' to 'add'
      if (roleExists.get('storekeeper')) {
        const cur = getPerm.get('storekeeper', 'services');
        if (cur && cur.level === 'view') {
          setPerm.run('storekeeper', 'services', 'add');
          stats.storekeeperServicesUpdated++;
        }
      }
    }

    // 5. Backfill missing capabilities for existing roles
    if (hasTable(db, 'role_capabilities')) {
      const roleExists = db.prepare('SELECT 1 FROM roles WHERE name = ?');
      const getCap = db.prepare('SELECT granted FROM role_capabilities WHERE role = ? AND capability = ?');
      const setCap = db.prepare(`
        INSERT INTO role_capabilities (role, capability, granted)
        VALUES (?, ?, 1)
        ON CONFLICT(role, capability) DO UPDATE SET granted = 1
      `);
      for (const [role, caps] of Object.entries(ROLE_CAPS_BACKFILL)) {
        if (!roleExists.get(role)) continue;
        for (const cap of caps) {
          const cur = getCap.get(role, cap);
          if (!cur || Number(cur.granted) !== 1) {
            setCap.run(role, cap);
            stats.roleCapsBackfilled++;
          }
        }
      }
    }

    // 6. Sync services.create = 1 for users with explicit services IN ('add','edit','full') override
    if (hasTable(db, 'user_permissions') && hasTable(db, 'user_capabilities')) {
      const svcUsers = db.prepare(
        "SELECT DISTINCT user_id FROM user_permissions WHERE section = 'services' AND level IN ('add', 'edit', 'full')"
      ).all();
      const upsertUserCap = db.prepare(`
        INSERT OR IGNORE INTO user_capabilities (user_id, capability, granted)
        VALUES (?, 'services.create', 1)
      `);
      for (const u of svcUsers) {
        const res = upsertUserCap.run(u.user_id);
        stats.userServiceCapsSynced += res.changes;
      }
    }
  });

  apply();
  return stats;
}

module.exports = { runMigration, ROLE_TOOLS_RESTORE, ROLE_CAPS_BACKFILL };
