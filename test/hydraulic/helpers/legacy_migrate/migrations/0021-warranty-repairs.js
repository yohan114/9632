'use strict';

/**
 * Migration 0021 — Hydraulic Hose Shop Warranty Repairs & Rework Workflow.
 *
 * Adds first-class warranty repair support so defective material or workmanship
 * rework jobs can be issued at Rs. 0.00 to the customer/machine while:
 *   1. Deducting replacement hose/fitting inventory at exact landed cost.
 *   2. Posting replacement stock cost to GL 6500 (Warranty & Rework Repairs)
 *      with zero Accounts Receivable and zero Sales Revenue.
 *   3. Preserving technician labour payout in `InvoiceItems.LabourPayRate` /
 *      `LabourPayAmount` when `PayTechnicianLabour = 1` (default for Material
 *      Fault / Goodwill) so the technician is still paid via Labour Bills,
 *      while keeping Crimping / Welding / Lathe workmanship faults as unpaid
 *      rework (`PayTechnicianLabour = 0`) by default.
 */

function hasCol(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}

function tableExists(db, table) {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  );
}

module.exports = {
  name: 'Hydraulic warranty repairs, rework labour payout & GL 6500 account',
  up(db) {
    // 1. Seed GL Account 6500 — Warranty & Rework Repairs
    if (tableExists(db, 'Accounts')) {
      const exists = db.prepare("SELECT AccountID FROM Accounts WHERE Code = '6500'").get();
      if (!exists) {
        db.prepare(`
          INSERT INTO Accounts (Code, Name, Type, Notes, Active, CreatedAt)
          VALUES ('6500', 'Warranty & Rework Repairs', 'expense',
                  'Replacement stock and rework costs absorbed on zero-charge warranty repairs',
                  1, datetime('now','localtime'))
        `).run();
      }
    }

    // 2. Additive Warranty metadata columns on Invoices
    if (!hasCol(db, 'Invoices', 'IsWarranty')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN IsWarranty INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasCol(db, 'Invoices', 'WarrantyFaultType')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN WarrantyFaultType TEXT');
    }
    if (!hasCol(db, 'Invoices', 'PayTechnicianLabour')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN PayTechnicianLabour INTEGER NOT NULL DEFAULT 1');
    }
    if (!hasCol(db, 'Invoices', 'OriginalInvoiceID')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN OriginalInvoiceID INTEGER');
    }
    if (!hasCol(db, 'Invoices', 'OriginalInvoiceNo')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN OriginalInvoiceNo TEXT');
    }
    if (!hasCol(db, 'Invoices', 'WarrantyNotes')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN WarrantyNotes TEXT');
    }

    // 3. Additive Technician Labour Payout columns on InvoiceItems
    //    Allows customer-billed Rate/Amount to stay Rs. 0.00 on Warranty jobs
    //    while preserving exact workshop labour payout when PayTechnicianLabour = 1.
    if (!hasCol(db, 'InvoiceItems', 'LabourPayRate')) {
      db.exec('ALTER TABLE InvoiceItems ADD COLUMN LabourPayRate REAL');
    }
    if (!hasCol(db, 'InvoiceItems', 'LabourPayAmount')) {
      db.exec('ALTER TABLE InvoiceItems ADD COLUMN LabourPayAmount REAL');
    }

    db.exec('CREATE INDEX IF NOT EXISTS idx_Invoices_IsWarranty ON Invoices(IsWarranty)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_Invoices_OriginalInvoiceID ON Invoices(OriginalInvoiceID)');
  },
};
