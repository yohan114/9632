'use strict';

/**
 * Migration 085 — Transaction-Level Historical Site Attribution (`project_id` Snapshots)
 *
 * Solves two foundational Site Costing architecture gaps safely & idempotently:
 *   1. Adds nullable `project_id INTEGER` + `project_id_source TEXT` snapshot columns to every
 *      maintenance/cost transaction table missing them (`service_jobs`, `issues`,
 *      `general_item_txns`, `tyre_battery_issues`, `outsourcing_requests`), adds audit provenance
 *      `project_id_source TEXT` to tables that already have `project_id` (`job_cards`,
 *      `stock_ledger`, `fuel_issues`, `fleet_bills`, `vehicle_hiring_revenue`,
 *      `vehicle_driver_other_costs`), and adds `W1ProjectID` + `W1ProjectSource` to
 *      `hydraulic.db`'s `Invoices` (without touching Hydraulic's existing `SiteID = 'main'`).
 *   2. Runs a safe, NON-DESTRUCTIVE historical backfill (NEVER overwrites an already-populated
 *      explicit `project_id`) using the 9-tier point-in-time precedence chain:
 *        explicit -> tank_site (fuel) -> parent_jc / parent_jr -> assignment_history
 *        -> same_month_fuel -> same_month_bill -> asset_moves -> site_store
 *        -> site_text_match -> fallback_asset_current -> unassigned (NULL)
 *   3. Creates targeted `(project_id, date)` indexes for fast Site Costing queries.
 */

const { buildProjectTextIndex, matchSiteText, isoDate10 } = require('../lib/site_attribution');

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function getCols(db, table) {
  if (!hasTable(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
}

function ensureCol(db, table, col, def, logArr) {
  const cols = getCols(db, table);
  if (!cols.has(col)) {
    db.exec(`ALTER TABLE "${table}" ADD COLUMN ${col} ${def}`);
    if (logArr) logArr.push(`${table}.${col}`);
    return true;
  }
  return false;
}

function loadBackfillContext(db) {
  const projIdx = hasTable(db, 'projects') ? buildProjectTextIndex(db) : null;

  // Assets default project map
  const assetMap = new Map();
  if (hasTable(db, 'assets')) {
    for (const a of db.prepare('SELECT id, current_project_id, home_project_id FROM assets').all()) {
      assetMap.set(Number(a.id), {
        current: a.current_project_id ? Number(a.current_project_id) : null,
        home: a.home_project_id ? Number(a.home_project_id) : null,
      });
    }
  }

  // Store locations -> project_id map
  const storeProjMap = new Map();
  if (hasTable(db, 'store_locations')) {
    const slCols = getCols(db, 'store_locations');
    if (slCols.has('project_id')) {
      for (const s of db.prepare('SELECT id, project_id FROM store_locations WHERE project_id IS NOT NULL').all()) {
        storeProjMap.set(Number(s.id), Number(s.project_id));
      }
    }
  }

  // Fuel tanks -> project_id map
  const tankProjMap = new Map();
  if (hasTable(db, 'fuel_tanks')) {
    const ftCols = getCols(db, 'fuel_tanks');
    if (ftCols.has('project_id')) {
      for (const t of db.prepare('SELECT id, project_id FROM fuel_tanks WHERE project_id IS NOT NULL').all()) {
        tankProjMap.set(String(t.id), Number(t.project_id));
      }
    }
  }

  // Dated deployment intervals (fleet_asset_assignments)
  const assignsByAsset = new Map();
  if (hasTable(db, 'fleet_asset_assignments')) {
    for (const r of db.prepare(`
      SELECT asset_id, project_id, substr(start_date, 1, 10) AS s,
             CASE WHEN end_date IS NOT NULL THEN substr(end_date, 1, 10) ELSE NULL END AS e
        FROM fleet_asset_assignments
       WHERE asset_id IS NOT NULL AND project_id IS NOT NULL AND start_date IS NOT NULL
       ORDER BY substr(start_date, 1, 10) ASC, rowid ASC
    `).all()) {
      const aid = Number(r.asset_id);
      if (!assignsByAsset.has(aid)) assignsByAsset.set(aid, []);
      assignsByAsset.get(aid).push({ pid: Number(r.project_id), s: r.s, e: r.e });
    }
  }

  // Same-month fuel slips per asset (for nearest-date / dominant-month lookup)
  const fuelByAssetYm = new Map();
  if (hasTable(db, 'fuel_issues')) {
    const fiCols = getCols(db, 'fuel_issues');
    const voidExpr = fiCols.has('is_voided') && fiCols.has('voided')
      ? 'COALESCE(fi.is_voided, fi.voided, 0) = 0'
      : (fiCols.has('is_voided') ? 'COALESCE(fi.is_voided, 0) = 0' : (fiCols.has('voided') ? 'COALESCE(fi.voided, 0) = 0' : '1 = 1'));
    const hasSrcTank = fiCols.has('source_tank_id');
    const hasBulkTank = fiCols.has('bulk_tank_id');
    const tankExpr = hasSrcTank && hasBulkTank ? 'COALESCE(fi.source_tank_id, fi.bulk_tank_id)'
      : (hasSrcTank ? 'fi.source_tank_id' : (hasBulkTank ? 'fi.bulk_tank_id' : 'NULL'));
    const pCols = [
      fiCols.has('target_project_id') ? 'fi.target_project_id' : null,
      fiCols.has('project_id') ? 'fi.project_id' : null,
      fiCols.has('source_project_id') ? 'fi.source_project_id' : null,
    ].filter(Boolean);
    const rawPidExpr = pCols.length ? `COALESCE(${pCols.join(', ')})` : 'NULL';

    for (const f of db.prepare(`
      SELECT fi.asset_id, substr(fi.issue_date, 1, 10) AS d, ${tankExpr} AS tid, ${rawPidExpr} AS rpid
        FROM fuel_issues fi
       WHERE fi.asset_id IS NOT NULL AND fi.issue_date IS NOT NULL AND ${voidExpr}
    `).all()) {
      const d = isoDate10(f.d);
      if (!d) continue;
      const pid = (f.tid != null && tankProjMap.has(String(f.tid)))
        ? tankProjMap.get(String(f.tid))
        : (f.rpid ? Number(f.rpid) : null);
      if (!pid) continue;
      const key = `${Number(f.asset_id)}|${d.slice(0, 7)}`;
      if (!fuelByAssetYm.has(key)) fuelByAssetYm.set(key, []);
      fuelByAssetYm.get(key).push({ d, pid });
    }
  }

  // Same-month hire bills per asset
  const billsByAssetYm = new Map();
  if (hasTable(db, 'fleet_bills')) {
    for (const b of db.prepare(`
      SELECT asset_id, period_key, project_id
        FROM fleet_bills
       WHERE asset_id IS NOT NULL AND project_id IS NOT NULL AND status != 'VOID'
       ORDER BY id DESC
    `).all()) {
      const key = `${Number(b.asset_id)}|${b.period_key}`;
      if (!billsByAssetYm.has(key)) billsByAssetYm.set(key, Number(b.project_id));
    }
  }

  // Asset moves history
  const movesByAsset = new Map();
  if (hasTable(db, 'asset_moves')) {
    for (const m of db.prepare('SELECT asset_id, substr(move_date, 1, 10) AS d, from_project_id, to_project_id FROM asset_moves ORDER BY move_date ASC, id ASC').all()) {
      const aid = Number(m.asset_id);
      if (!movesByAsset.has(aid)) movesByAsset.set(aid, []);
      movesByAsset.get(aid).push({
        d: m.d,
        fromPid: m.from_project_id ? Number(m.from_project_id) : null,
        toPid: m.to_project_id ? Number(m.to_project_id) : null,
      });
    }
  }

  // Job request -> project_id map
  const jrProjMap = new Map();
  if (hasTable(db, 'job_requests')) {
    const jrCols = getCols(db, 'job_requests');
    if (jrCols.has('project_id')) {
      for (const jr of db.prepare('SELECT id, project_id FROM job_requests WHERE project_id IS NOT NULL').all()) {
        jrProjMap.set(Number(jr.id), Number(jr.project_id));
      }
    }
  }

  // Job card -> project_id map (populated initially from explicit job_cards, updated after job_cards backfill!)
  const jcProjMap = new Map();
  const refreshJobCardProjMap = () => {
    jcProjMap.clear();
    if (hasTable(db, 'job_cards')) {
      for (const jc of db.prepare('SELECT id, project_id FROM job_cards WHERE project_id IS NOT NULL').all()) {
        jcProjMap.set(Number(jc.id), Number(jc.project_id));
      }
    }
  };
  refreshJobCardProjMap();

  const dayDiff = (d1, d2) => {
    const t1 = Date.parse(`${d1}T00:00:00Z`);
    const t2 = Date.parse(`${d2}T00:00:00Z`);
    return (Number.isFinite(t1) && Number.isFinite(t2)) ? Math.abs(t1 - t2) : 1e15;
  };

  function resolveRow({ assetId, txDate, existingPid, jcId, jrId, physStoreId, siteText }) {
    if (existingPid != null && Number(existingPid) > 0) {
      return { pid: Number(existingPid), src: 'explicit' };
    }
    if (jcId != null && jcProjMap.has(Number(jcId))) {
      return { pid: jcProjMap.get(Number(jcId)), src: 'parent_jc' };
    }
    if (jrId != null && jrProjMap.has(Number(jrId))) {
      return { pid: jrProjMap.get(Number(jrId)), src: 'parent_jr' };
    }

    const aid = assetId != null && Number(assetId) > 0 ? Number(assetId) : null;
    const d = isoDate10(txDate);
    const ym = d ? d.slice(0, 7) : null;

    if (aid && d) {
      // Point-in-time dated deployment span
      const list = assignsByAsset.get(aid);
      if (list && list.length) {
        let best = null;
        for (const span of list) {
          if (span.s <= d && (!span.e || span.e >= d)) {
            best = span.pid; // later start_date wins ties
          }
        }
        if (best) return { pid: best, src: 'assignment_history' };
      }

      // Same-month fuel tank site (nearest date wins if vehicle moved mid-month)
      if (ym) {
        const fList = fuelByAssetYm.get(`${aid}|${ym}`);
        if (fList && fList.length) {
          let bestPid = fList[0].pid;
          let bestDiff = dayDiff(fList[0].d, d);
          for (let i = 1; i < fList.length; i++) {
            const df = dayDiff(fList[i].d, d);
            if (df < bestDiff) { bestDiff = df; bestPid = fList[i].pid; }
          }
          return { pid: bestPid, src: 'same_month_fuel' };
        }
        const bPid = billsByAssetYm.get(`${aid}|${ym}`);
        if (bPid) return { pid: bPid, src: 'same_month_bill' };
      }

      // Asset moves point-in-time replay
      const mv = movesByAsset.get(aid);
      if (mv && mv.length) {
        let at = mv[0].fromPid;
        for (const m of mv) {
          if (m.d && m.d <= d) at = m.toPid;
          else break;
        }
        if (at) return { pid: at, src: 'asset_moves' };
      }
    }

    // Physical site store link (never Central Main Store where project_id is NULL)
    if (physStoreId != null && storeProjMap.has(Number(physStoreId))) {
      return { pid: storeProjMap.get(Number(physStoreId)), src: 'site_store' };
    }

    // Free-text site name match
    if (siteText && projIdx) {
      const matched = matchSiteText(siteText, projIdx);
      if (matched) return { pid: matched, src: 'site_text_match' };
    }

    // Last resort: asset's current/home project
    if (aid) {
      const a = assetMap.get(aid);
      if (a && (a.current || a.home)) {
        return { pid: a.current || a.home, src: 'fallback_asset_current' };
      }
    }

    return { pid: null, src: 'unassigned' };
  }

  return { tankProjMap, resolveRow, refreshJobCardProjMap };
}

function runMigration(db, opts = {}) {
  const result = {
    addedColumns: [],
    backfill: {},
    indexesCreated: 0,
    hydraulic: null,
  };

  const bump = (tbl, src) => {
    if (!result.backfill[tbl]) result.backfill[tbl] = {};
    result.backfill[tbl][src] = (result.backfill[tbl][src] || 0) + 1;
  };

  const execTx = db.transaction(() => {
    // 1. Add missing snapshot columns (strictly additive & nullable)
    const addBoth = [
      'service_jobs',
      'issues',
      'general_item_txns',
      'tyre_battery_issues',
      'outsourcing_requests',
    ];
    for (const tbl of addBoth) {
      if (!hasTable(db, tbl)) continue;
      ensureCol(db, tbl, 'project_id', 'INTEGER', result.addedColumns);
      ensureCol(db, tbl, 'project_id_source', 'TEXT', result.addedColumns);
    }

    const addSourceOnly = [
      'job_cards',
      'stock_ledger',
      'fuel_issues',
      'fleet_bills',
      'vehicle_hiring_revenue',
      'vehicle_driver_other_costs',
    ];
    for (const tbl of addSourceOnly) {
      if (!hasTable(db, tbl)) continue;
      ensureCol(db, tbl, 'project_id', 'INTEGER', result.addedColumns);
      ensureCol(db, tbl, 'project_id_source', 'TEXT', result.addedColumns);
    }

    // 2. Mark already-explicit project_ids first (never overwrite!)
    for (const tbl of [...addBoth, ...addSourceOnly]) {
      if (!hasTable(db, tbl)) continue;
      db.prepare(`
        UPDATE "${tbl}"
           SET project_id_source = 'explicit'
         WHERE project_id IS NOT NULL
           AND (project_id_source IS NULL OR TRIM(project_id_source) = '')
      `).run();
    }

    const ctx = loadBackfillContext(db);

    // 3. Backfill `fuel_issues.project_id` from tank site / target_project_id / source_project_id
    if (hasTable(db, 'fuel_issues')) {
      const fiCols = getCols(db, 'fuel_issues');
      const hasSrcTank = fiCols.has('source_tank_id');
      const hasBulkTank = fiCols.has('bulk_tank_id');
      const tankExpr = hasSrcTank && hasBulkTank ? 'COALESCE(source_tank_id, bulk_tank_id)'
        : (hasSrcTank ? 'source_tank_id' : (hasBulkTank ? 'bulk_tank_id' : 'NULL'));
      const tgtExpr = fiCols.has('target_project_id') ? 'target_project_id' : 'NULL';
      const srcExpr = fiCols.has('source_project_id') ? 'source_project_id' : 'NULL';
      const pumpExpr = fiCols.has('pump_location') ? 'pump_location' : 'NULL';

      const rows = db.prepare(`
        SELECT id, asset_id, substr(issue_date, 1, 10) AS d,
               ${tankExpr} AS tid, ${tgtExpr} AS tpid, ${srcExpr} AS spid, ${pumpExpr} AS ploc
          FROM fuel_issues
         WHERE project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE fuel_issues SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        let pid = null;
        let src = null;
        if (r.tid != null && ctx.tankProjMap.has(String(r.tid))) {
          pid = ctx.tankProjMap.get(String(r.tid));
          src = 'tank_site';
        } else if (r.tpid) {
          pid = Number(r.tpid);
          src = 'explicit';
        } else if (r.spid) {
          pid = Number(r.spid);
          src = 'explicit';
        } else {
          const res = ctx.resolveRow({ assetId: r.asset_id, txDate: r.d, siteText: r.ploc });
          pid = res.pid;
          src = res.src;
        }
        upd.run(pid, src, r.id);
        bump('fuel_issues', src);
      }
    }

    // 4. Backfill `job_cards` FIRST (so child tables can inherit parent job_card.project_id!)
    if (hasTable(db, 'job_cards')) {
      const jcCols = getCols(db, 'job_cards');
      const hasJr = jcCols.has('job_request_id');
      const hasSite = jcCols.has('site');
      const hasStoreLoc = jcCols.has('issue_store_location_id');
      const dateExpr = "substr(COALESCE(NULLIF(completed_at,''), NULLIF(partial_closed_at,''), NULLIF(closed_at,''), NULLIF(started_at,''), NULLIF(requested_at,''), created_at), 1, 10)";
      const rows = db.prepare(`
        SELECT id, asset_id, ${dateExpr} AS d,
               ${hasJr ? 'job_request_id' : 'NULL'} AS jr_id,
               ${hasSite ? 'site' : 'NULL'} AS site_txt,
               ${hasStoreLoc ? 'issue_store_location_id' : 'NULL'} AS pstore_id
          FROM job_cards
         WHERE project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE job_cards SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({
          assetId: r.asset_id,
          txDate: r.d,
          jrId: r.jr_id,
          physStoreId: r.pstore_id,
          siteText: r.site_txt,
        });
        upd.run(res.pid, res.src, r.id);
        bump('job_cards', res.src);
      }
      ctx.refreshJobCardProjMap();
    }

    // 5. Backfill `service_jobs`
    if (hasTable(db, 'service_jobs')) {
      const sjCols = getCols(db, 'service_jobs');
      const hasJcId = sjCols.has('job_card_id');
      const hasJrId = sjCols.has('job_request_id');
      const hasPStore = sjCols.has('physical_store_id');
      const rows = db.prepare(`
        SELECT id, asset_id, substr(service_date, 1, 10) AS d, site_location,
               ${hasJcId ? 'job_card_id' : 'NULL'} AS jc_id,
               ${hasJrId ? 'job_request_id' : 'NULL'} AS jr_id,
               ${hasPStore ? 'physical_store_id' : 'NULL'} AS pstore_id
          FROM service_jobs
         WHERE project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE service_jobs SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({
          assetId: r.asset_id,
          txDate: r.d,
          jcId: r.jc_id,
          jrId: r.jr_id,
          physStoreId: r.pstore_id,
          siteText: r.site_location,
        });
        upd.run(res.pid, res.src, r.id);
        bump('service_jobs', res.src);
      }
    }

    // 6. Backfill `issues`
    if (hasTable(db, 'issues')) {
      const iCols = getCols(db, 'issues');
      const hasPStore = iCols.has('physical_store_id');
      const rows = db.prepare(`
        SELECT id, asset_id, job_id, substr(issue_date, 1, 10) AS d,
               ${hasPStore ? 'physical_store_id' : 'NULL'} AS pstore_id
          FROM issues
         WHERE project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE issues SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({
          assetId: r.asset_id,
          txDate: r.d,
          jcId: r.job_id,
          physStoreId: r.pstore_id,
        });
        upd.run(res.pid, res.src, r.id);
        bump('issues', res.src);
      }
    }

    // 7. Backfill `stock_ledger` (issues only; receipts/openings aren't site costs)
    if (hasTable(db, 'stock_ledger')) {
      const slCols = getCols(db, 'stock_ledger');
      const hasPStore = slCols.has('physical_store_id');
      const rows = db.prepare(`
        SELECT id, asset_id, job_id, substr(txn_date, 1, 10) AS d,
               ${hasPStore ? 'physical_store_id' : 'NULL'} AS pstore_id
          FROM stock_ledger
         WHERE kind = 'issue' AND project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE stock_ledger SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({
          assetId: r.asset_id,
          txDate: r.d,
          jcId: r.job_id,
          physStoreId: r.pstore_id,
        });
        upd.run(res.pid, res.src, r.id);
        bump('stock_ledger', res.src);
      }
    }

    // 8. Backfill `general_item_txns` (issues only)
    if (hasTable(db, 'general_item_txns')) {
      const gCols = getCols(db, 'general_item_txns');
      const hasPStore = gCols.has('physical_store_id');
      const rows = db.prepare(`
        SELECT id, asset_id, job_id, substr(txn_date, 1, 10) AS d,
               ${hasPStore ? 'physical_store_id' : 'NULL'} AS pstore_id
          FROM general_item_txns
         WHERE txn_type = 'issue' AND project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE general_item_txns SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({
          assetId: r.asset_id,
          txDate: r.d,
          jcId: r.job_id,
          physStoreId: r.pstore_id,
        });
        upd.run(res.pid, res.src, r.id);
        bump('general_item_txns', res.src);
      }
    }

    // 9. Backfill `tyre_battery_issues`
    if (hasTable(db, 'tyre_battery_issues')) {
      const tbCols = getCols(db, 'tyre_battery_issues');
      const hasJobId = tbCols.has('job_id');
      const hasPStore = tbCols.has('physical_store_id');
      const rows = db.prepare(`
        SELECT id, asset_id, substr(issue_date, 1, 10) AS d, site,
               ${hasJobId ? 'job_id' : 'NULL'} AS job_id,
               ${hasPStore ? 'physical_store_id' : 'NULL'} AS pstore_id
          FROM tyre_battery_issues
         WHERE project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE tyre_battery_issues SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({
          assetId: r.asset_id,
          txDate: r.d,
          jcId: r.job_id,
          physStoreId: r.pstore_id,
          siteText: r.site,
        });
        upd.run(res.pid, res.src, r.id);
        bump('tyre_battery_issues', res.src);
      }
    }

    // 10. Backfill `outsourcing_requests`, `vehicle_driver_other_costs`, `vehicle_hiring_revenue`, `fleet_bills`
    if (hasTable(db, 'outsourcing_requests')) {
      const orCols = getCols(db, 'outsourcing_requests');
      const rows = db.prepare(`
        SELECT id, asset_id, repair_job_id, substr(COALESCE(required_date, created_at), 1, 10) AS d,
               ${orCols.has('store_location_id') ? 'store_location_id' : 'NULL'} AS pstore_id
          FROM outsourcing_requests
         WHERE project_id IS NULL
      `).all();
      const upd = db.prepare('UPDATE outsourcing_requests SET project_id = ?, project_id_source = ? WHERE id = ?');
      for (const r of rows) {
        const res = ctx.resolveRow({ assetId: r.asset_id, txDate: r.d, jcId: r.repair_job_id, physStoreId: r.pstore_id });
        upd.run(res.pid, res.src, r.id);
        bump('outsourcing_requests', res.src);
      }
    }

    for (const [tbl, dateCol] of [
      ['vehicle_driver_other_costs', "substr(COALESCE(NULLIF(TRIM(date), ''), month || '-01'), 1, 10)"],
      ['vehicle_hiring_revenue', "substr(COALESCE(NULLIF(TRIM(date), ''), month || '-01'), 1, 10)"],
      ['fleet_bills', "COALESCE(period_end, period_key || '-28')"],
    ]) {
      if (!hasTable(db, tbl)) continue;
      const rows = db.prepare(`SELECT id, asset_id, ${dateCol} AS d FROM "${tbl}" WHERE project_id IS NULL`).all();
      const upd = db.prepare(`UPDATE "${tbl}" SET project_id = ?, project_id_source = ? WHERE id = ?`);
      for (const r of rows) {
        const res = ctx.resolveRow({ assetId: r.asset_id, txDate: r.d });
        upd.run(res.pid, res.src, r.id);
        bump(tbl, res.src);
      }
    }

    // 11. Indexes for fast transaction-level Site Costing queries
    const indexDefs = [
      ['service_jobs', 'CREATE INDEX IF NOT EXISTS idx_service_jobs_proj_date ON service_jobs(project_id, service_date)'],
      ['issues', 'CREATE INDEX IF NOT EXISTS idx_issues_proj_date ON issues(project_id, issue_date)'],
      ['general_item_txns', 'CREATE INDEX IF NOT EXISTS idx_gen_txns_proj_date ON general_item_txns(project_id, txn_date)'],
      ['tyre_battery_issues', 'CREATE INDEX IF NOT EXISTS idx_tb_issues_proj_date ON tyre_battery_issues(project_id, issue_date)'],
      ['job_cards', 'CREATE INDEX IF NOT EXISTS idx_job_cards_proj_comp ON job_cards(project_id, completed_at)'],
      ['stock_ledger', 'CREATE INDEX IF NOT EXISTS idx_stock_ledger_proj_date ON stock_ledger(project_id, txn_date)'],
      ['fuel_issues', 'CREATE INDEX IF NOT EXISTS idx_fuel_issues_proj_date ON fuel_issues(project_id, issue_date)'],
      ['fleet_bills', 'CREATE INDEX IF NOT EXISTS idx_fleet_bills_proj_period ON fleet_bills(project_id, period_key)'],
      ['fleet_asset_assignments', 'CREATE INDEX IF NOT EXISTS idx_faa_asset_dates ON fleet_asset_assignments(asset_id, start_date, end_date)'],
      ['outsourcing_requests', 'CREATE INDEX IF NOT EXISTS idx_out_req_proj ON outsourcing_requests(project_id)'],
    ];
    for (const [tbl, sql] of indexDefs) {
      if (!hasTable(db, tbl)) continue;
      try {
        db.exec(sql);
        result.indexesCreated++;
      } catch (_) {}
    }

    // 12. Optional Hydraulic DB Invoices W1ProjectID + W1ProjectSource backfill
    let hdb = opts.hydraulicDb || null;
    if (!hdb) {
      try {
        const config = require('../config');
        if (config.hydraulicEnabled) {
          const hConn = require('../hydraulic/db');
          if (hConn && hConn._db) hdb = hConn._db;
        }
      } catch (_) {}
    }
    if (hdb && hasTable(hdb, 'Invoices')) {
      const hStat = { addedCols: [], counts: {} };
      const hTx = hdb.transaction(() => {
        ensureCol(hdb, 'Invoices', 'W1ProjectID', 'INTEGER', hStat.addedCols);
        ensureCol(hdb, 'Invoices', 'W1ProjectSource', 'TEXT', hStat.addedCols);
        hdb.prepare(`
          UPDATE Invoices
             SET W1ProjectSource = 'explicit'
           WHERE W1ProjectID IS NOT NULL
             AND (W1ProjectSource IS NULL OR TRIM(W1ProjectSource) = '')
        `).run();

        const hasMachines = hasTable(hdb, 'Machines');
        const hasW1Aid = hasMachines && getCols(hdb, 'Machines').has('W1AssetID');
        const hasW1Jc = getCols(hdb, 'Invoices').has('W1JobCardID');
        const invRows = hdb.prepare(`
          SELECT i.InvoiceID, substr(i.InvoiceDate, 1, 10) AS d,
                 ${hasW1Jc ? 'i.W1JobCardID' : 'NULL'} AS jc_id,
                 ${hasW1Aid ? 'm.W1AssetID' : 'NULL'} AS asset_id
            FROM Invoices i
            ${hasMachines ? 'LEFT JOIN Machines m ON m.MachineID = i.MachineID' : ''}
           WHERE i.W1ProjectID IS NULL
        `).all();
        const updH = hdb.prepare('UPDATE Invoices SET W1ProjectID = ?, W1ProjectSource = ? WHERE InvoiceID = ?');
        for (const r of invRows) {
          const res = ctx.resolveRow({ assetId: r.asset_id, txDate: r.d, jcId: r.jc_id });
          updH.run(res.pid, res.src, r.InvoiceID);
          hStat.counts[res.src] = (hStat.counts[res.src] || 0) + 1;
        }
        try {
          hdb.exec('CREATE INDEX IF NOT EXISTS idx_hyd_invoices_w1proj_date ON Invoices(W1ProjectID, InvoiceDate)');
        } catch (_) {}
      });
      hTx();
      result.hydraulic = hStat;
    }
  });

  execTx();
  return result;
}

module.exports = { runMigration };
