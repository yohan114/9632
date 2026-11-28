'use strict';

/**
 * Migration 0020 — Finance Double-Count Reconciliation Columns for WorkshopOne Vehicle P&L.
 *
 * Allows Finance (`costing.manage` / `hydraulic.report.reconcile`) to verify every
 * finalized internal Hydraulic Hose Shop invoice against overlapping WorkshopOne
 * Job Cards / Store Issues before folding it into authoritative Vehicle Costing,
 * Fleet Profitability P&L, and Cost Teardown:
 *
 *   - PENDING_REVIEW     : Default for vehicle-linked internal bills (shown separately, not folded)
 *   - INCLUDE_OUR_COST   : Verified — fold Actual Shop Landed Cost (OurCostTotal) into Vehicle P&L
 *   - INCLUDE_BILLED     : Verified — fold Internal Billed Value (GrandTotal) into Vehicle P&L
 *   - EXCLUDE_DUPLICATE  : Already captured in WorkshopOne Job Card / Store Issue (excluded, audit-logged)
 *   - SHOP_OVERHEAD      : Non-vehicle standby / workshop overhead hose (not attributed to a vehicle)
 */

function hasCol(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}

module.exports = {
  name: 'WorkshopOne vehicle P&L cost reconciliation status',
  up(db) {
    if (!hasCol(db, 'Invoices', 'W1CostStatus')) {
      db.exec("ALTER TABLE Invoices ADD COLUMN W1CostStatus TEXT NOT NULL DEFAULT 'PENDING_REVIEW'");
    }
    if (!hasCol(db, 'Invoices', 'W1CostBasisAmount')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN W1CostBasisAmount REAL');
    }
    if (!hasCol(db, 'Invoices', 'W1CostReviewedBy')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN W1CostReviewedBy TEXT');
    }
    if (!hasCol(db, 'Invoices', 'W1CostReviewedAt')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN W1CostReviewedAt TEXT');
    }
    if (!hasCol(db, 'Invoices', 'W1CostReviewNote')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN W1CostReviewNote TEXT');
    }

    db.exec('CREATE INDEX IF NOT EXISTS idx_Invoices_W1CostStatus ON Invoices(W1CostStatus)');

    // Tag bills belonging to non-vehicle shop_overhead machines automatically
    if (hasCol(db, 'Machines', 'LinkStatus')) {
      db.exec(`
        UPDATE Invoices
           SET W1CostStatus = 'SHOP_OVERHEAD'
         WHERE COALESCE(IsInternal, 0) = 1
           AND W1CostStatus = 'PENDING_REVIEW'
           AND MachineID IN (SELECT MachineID FROM Machines WHERE LinkStatus = 'shop_overhead')
      `);
    }
  },
};
