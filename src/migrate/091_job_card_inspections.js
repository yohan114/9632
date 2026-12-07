'use strict';

/**
 * Migration 091: Job Card Section-Wise Photo Inspections (Before Work & After Work)
 *
 * Additive, idempotent migration creating:
 *   - job_card_inspections        (per job card + stage + section condition remarks)
 *   - job_card_inspection_photos  (multiple photos per stage & section with relative paths)
 */

function runMigration(db) {
  const hadInspections = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_card_inspections'")
    .get();
  const hadPhotos = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_card_inspection_photos'")
    .get();

  db.exec(`
    CREATE TABLE IF NOT EXISTS job_card_inspections (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      job_card_id  INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
      stage        TEXT NOT NULL CHECK (stage IN ('BEFORE_WORK', 'AFTER_WORK')),
      section      TEXT NOT NULL CHECK (section IN ('EXTERIOR', 'INTERIOR', 'ENGINE_MECHANICAL', 'HYDRAULIC', 'OIL_LEVELS', 'OTHER')),
      notes        TEXT,
      updated_by   INTEGER REFERENCES users(id),
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(job_card_id, stage, section)
    );

    CREATE TABLE IF NOT EXISTS job_card_inspection_photos (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      inspection_id   INTEGER REFERENCES job_card_inspections(id) ON DELETE SET NULL,
      job_card_id     INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
      stage           TEXT NOT NULL CHECK (stage IN ('BEFORE_WORK', 'AFTER_WORK')),
      section         TEXT NOT NULL CHECK (section IN ('EXTERIOR', 'INTERIOR', 'ENGINE_MECHANICAL', 'HYDRAULIC', 'OIL_LEVELS', 'OTHER')),
      file_path       TEXT NOT NULL,
      image_url       TEXT NOT NULL,
      file_name       TEXT NOT NULL,
      mime_type       TEXT NOT NULL,
      file_size       INTEGER NOT NULL DEFAULT 0,
      caption         TEXT,
      uploaded_by_id  INTEGER REFERENCES users(id),
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_jci_job_stage
      ON job_card_inspections (job_card_id, stage);

    CREATE INDEX IF NOT EXISTS idx_jcip_job_stage_section
      ON job_card_inspection_photos (job_card_id, stage, section, created_at);
  `);

  return {
    createdInspectionsTable: !hadInspections,
    createdPhotosTable: !hadPhotos,
  };
}

module.exports = { runMigration };
