'use strict';

/**
 * Migration 0019 — Canonical WorkshopOne Asset & Job Card Links.
 *
 * Adds nullable foreign-reference columns on Hydraulic `Machines`, `JobCards`,
 * and `Invoices` pointing to WorkshopOne's canonical `assets.id` and
 * `job_cards.id` (cross-DB references resolved in-process via assetBridge.js).
 * Never drops or renames existing columns; safe to run on live books.
 */

function hasColumn(db, table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
}

module.exports = {
  name: 'canonical WorkshopOne asset and job card links',

  up(db) {
    if (!hasColumn(db, 'Machines', 'W1AssetID')) {
      db.exec('ALTER TABLE Machines ADD COLUMN W1AssetID INTEGER');
    }
    if (!hasColumn(db, 'Machines', 'LinkStatus')) {
      db.exec("ALTER TABLE Machines ADD COLUMN LinkStatus TEXT NOT NULL DEFAULT 'unmatched'");
    }
    if (!hasColumn(db, 'Machines', 'LinkedAt')) {
      db.exec('ALTER TABLE Machines ADD COLUMN LinkedAt TEXT');
    }
    if (!hasColumn(db, 'Machines', 'LinkedBy')) {
      db.exec('ALTER TABLE Machines ADD COLUMN LinkedBy TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS IX_Machines_W1Asset ON Machines(W1AssetID)');

    if (!hasColumn(db, 'JobCards', 'W1JobCardID')) {
      db.exec('ALTER TABLE JobCards ADD COLUMN W1JobCardID INTEGER');
    }
    if (!hasColumn(db, 'Invoices', 'W1JobCardID')) {
      db.exec('ALTER TABLE Invoices ADD COLUMN W1JobCardID INTEGER');
    }
    db.exec('CREATE INDEX IF NOT EXISTS IX_Invoices_W1JobCard ON Invoices(W1JobCardID)');
  },
};
