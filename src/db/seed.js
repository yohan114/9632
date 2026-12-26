'use strict';

// PostgreSQL 16+ fresh-environment bootstrap seed (dev/staging/testing).
// Creates canonical default workshops (CW, MTR), core roles, demo accounts,
// and starter projects/assets/products/store items when `core.users` has no `admin`.
//
// Run:
//   npm run migrate && npm run seed

const config = require('../config');
const { migratePostgres, seedWorkshopCatalogue } = require('./postgres_migrate');
const { runtimeDb, coreDb, closeRuntimeDb } = require('./runtime');
const auth = require('../lib/auth');

async function seedPostgres() {
  config.assertPostgresConfig();
  const db = runtimeDb();
  const core = coreDb();
  const force = process.argv.includes('--force');

  try {
    await migratePostgres(db);

    const existingAdmin = await core.get('SELECT id FROM core.users WHERE username = ?', ['admin']);
    if (existingAdmin && !force) {
      console.log('Already seeded (core.users "admin" exists). Pass --force to add missing seed rows.');
      return;
    }

    await db.withTransaction(async (tx) => {
      // 1. Default workshops
      const workshops = [
        ['CW', 'Central Workshop', 'Badalgama', true, true],
        ['MTR', 'Muthur Workshop', 'Muthur', true, false],
      ];
      let cwId = null;
      for (const [code, name, place, ownStore, isDefault] of workshops) {
        let row = await tx.get('SELECT id FROM core.workshops WHERE UPPER(code) = ?', [code]);
        if (!row) {
          const ins = await tx.run(
            `INSERT INTO core.workshops (code, name, place, own_store, is_default, active)
             VALUES (?, ?, ?, ?, ?, TRUE) RETURNING id`,
            [code, name, place, ownStore, isDefault]
          );
          row = { id: Number(ins.lastInsertRowid) };
        }
        if (code === 'CW') cwId = Number(row.id);
      }

      // 2. Core roles
      const roles = [
        ['admin', 'Administrator'],
        ['storekeeper', 'Workshop Storekeeper'],
        ['main_storekeeper', 'Main Stores Storekeeper'],
        ['transport_manager', 'Transport Manager'],
        ['assistant_transport_manager', 'Transport Assistant Manager'],
        ['operational_manager', 'Operational Manager'],
        ['workshop', 'Workshop / Mechanic Supervisor'],
        ['manager', 'Manager'],
        ['viewer', 'Viewer'],
      ];
      const roleIds = new Map();
      for (const [name, label] of roles) {
        await tx.run(
          'INSERT INTO core.roles (name, label, active) VALUES (?, ?, TRUE) ON CONFLICT (name) DO NOTHING',
          [name, label]
        );
        const r = await tx.get('SELECT id FROM core.roles WHERE name = ?', [name]);
        if (r) roleIds.set(name, Number(r.id));
      }

      // 3. Demo users (username == password for local dev; blocked in production until rotated)
      const users = [
        ['admin', 'admin', 'System Admin', ['admin']],
        ['store', 'store', 'Sunil (Storekeeper)', ['storekeeper']],
        ['transport', 'transport', 'Transport Manager', ['transport_manager']],
        ['asst', 'asst', 'Transport Assistant Manager', ['assistant_transport_manager']],
        ['ops', 'ops', 'Operational Manager', ['operational_manager', 'manager']],
        ['mech', 'mech', 'Workshop Supervisor', ['workshop']],
        ['viewer', 'viewer', 'Read-only Viewer', ['viewer']],
      ];
      for (const [username, pw, fullName, userRoles] of users) {
        let u = await tx.get('SELECT id FROM core.users WHERE username = ?', [username]);
        if (!u) {
          const ins = await tx.run(
            `INSERT INTO core.users (username, password_hash, full_name, active, workshop_id, must_change_password)
             VALUES (?, ?, ?, TRUE, ?, 0) RETURNING id`,
            [username, auth.hashPassword(pw), fullName, cwId]
          );
          u = { id: Number(ins.lastInsertRowid) };
        }
        for (const r of userRoles) {
          const rid = roleIds.get(r);
          if (rid) {
            await tx.run(
              'INSERT INTO core.user_roles (user_id, role_id) VALUES (?, ?) ON CONFLICT DO NOTHING',
              [Number(u.id), rid]
            );
          }
        }
      }

      // 4. Starter projects
      const projects = [
        ['CEP-03', 'CEP-03', 'Central'],
        ['MRW', 'Marawila', 'Marawila'],
        ['MTR', 'Muthur', 'Muthur'],
        ['IGM', 'Iginimitiya Project', 'Iginimitiya'],
        ['PC', 'Port City', 'Colombo'],
        ['BDG', 'Badalgama Workshop', 'Badalgama'],
        ['HO', 'Head Office', 'Colombo'],
      ];
      const projIds = new Map();
      for (const [code, name, location] of projects) {
        let p = await tx.get('SELECT id FROM core.projects WHERE code = ?', [code]);
        if (!p) {
          const ins = await tx.run(
            'INSERT INTO core.projects (code, name, location) VALUES (?, ?, ?) RETURNING id',
            [code, name, location]
          );
          p = { id: Number(ins.lastInsertRowid) };
        }
        projIds.set(code, Number(p.id));
      }

      // 5. Starter fleet assets
      const assets = [
        ['28-4314', 'Toyota', 'Double Cab', 'vehicle', 'CEP-03'],
        ['28-4315', 'Toyota', 'Double Cab', 'vehicle', 'MRW'],
        ['CAT-320', 'Caterpillar', 'Excavator', 'plant', 'IGM'],
        ['KOM-PC200', 'Komatsu', 'Excavator', 'plant', 'IGM'],
        ['JCB-3DX', 'JCB', 'Backhoe Loader', 'plant', 'PC'],
      ];
      for (const [code, brand, type, cls, proj] of assets) {
        const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
        const existing = await tx.get('SELECT id FROM core.assets WHERE code_norm = ?', [norm]);
        if (!existing) {
          const pid = projIds.get(proj) || null;
          await tx.run(
            `INSERT INTO core.assets (code, code_norm, brand, type, asset_class, home_project_id, current_project_id, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
            [code, norm, brand, type, cls, pid, pid]
          );
        }
      }

      // 6. Starter lubricants & store catalogue
      const products = [
        ['CI4', 'CI4 15W40 Engine Oil', 'L', 'engine_oil', 60, 1250],
        ['HD46', 'HD46 Hydraulic Oil', 'L', 'hydraulic', 80, 980],
        ['HD68', 'HD68 Hydraulic Oil', 'L', 'hydraulic', 80, 1010],
        ['80W90', '80W90 Gear Oil', 'L', 'gear', 40, 1150],
        ['DIESEL', 'Diesel', 'L', 'fuel', 500, 365],
      ];
      for (const [code, name, unit, category, reorderLevel, unitPrice] of products) {
        const existing = await tx.get('SELECT id FROM core.products WHERE code = ?', [code]);
        if (!existing) {
          const ins = await tx.run(
            `INSERT INTO core.products (code, name, unit, category, reorder_level, unit_price)
             VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
            [code, name, unit, category, reorderLevel, unitPrice]
          );
          await tx.run(
            'INSERT INTO core.product_prices (product_id, unit_price, effective_from) VALUES (?, ?, ?)',
            [Number(ins.lastInsertRowid), unitPrice, '2020-01-01']
          );
        }
      }

      const items = [
        ['Cotton Waste', 'GEN-001', 'consumable', 'kg', 10, true],
        ['Air Filter Element', 'FLT-AIR-01', 'filter', 'nos', 5, true],
        ['Brake Pad Set', 'BRK-PAD-01', 'spare', 'set', 2, false],
      ];
      for (const [name, pn, cat, unit, minStock, isGen] of items) {
        const existing = await tx.get('SELECT id FROM core.store_items WHERE part_number = ?', [pn]);
        if (!existing) {
          await tx.run(
            `INSERT INTO core.store_items (name, part_number, category, unit, min_stock, is_general, balance)
             VALUES (?, ?, ?, ?, ?, ?, 0)`,
            [name, pn, cat, unit, minStock, isGen]
          );
        }
      }
      await seedWorkshopCatalogue(tx, ['cw', 'mtr']);
    });

    console.log('PostgreSQL seed complete.');
    console.log('Demo logins: admin/admin, store/store, transport/transport, asst/asst, ops/ops, mech/mech, viewer/viewer');
  } finally {
    await closeRuntimeDb();
  }
}

if (require.main === module) {
  seedPostgres().catch((err) => {
    console.error('[seed] Failed:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = { seedPostgres };
