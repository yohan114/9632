-- PR 10: Targeted PostgreSQL 16+ Performance Indexes
-- Eliminates high-volume sequential scans identified in live pg_stat_user_tables audit:
--   - cw/mtr.tyre_battery_issues (3,235 seq scans / 19.5M tuples read)
--   - core.asset_aliases (2,861 seq scans / 3.5M tuples read)
--   - cw/mtr/core.meter_readings (1,228 seq scans / 2.3M tuples read)
--   - core.fleet_rental_rates (1,090 seq scans, 0% index usage)
--   - core.vehicle_documents (dashboard missing statutory doc count)
--
-- Idempotent and safe inside migratePostgres() transaction + ensureWorkshopSchema().

-- 1. Core-owned hot tables
CREATE INDEX IF NOT EXISTS idx_asset_aliases_pending_queue
  ON core.asset_aliases (hit_count DESC, updated_at DESC)
  WHERE COALESCE(resolved, 0) = 0;

CREATE INDEX IF NOT EXISTS idx_fleet_rental_rates_asset_updated
  ON core.fleet_rental_rates (asset_id, updated_at DESC)
  WHERE asset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fleet_rental_rates_category
  ON core.fleet_rental_rates (LOWER(TRIM(category_name)), updated_at DESC)
  WHERE category_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_meter_readings_asset_date_id
  ON core.meter_readings (asset_id, reading_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_vdocs_missing_required
  ON core.vehicle_documents (asset_id)
  WHERE is_required IS TRUE AND is_exempt IS NOT TRUE AND current_version_id IS NULL;

-- 2. Workshop-owned hot tables helper (reused by ensureWorkshopSchema for dynamic workshops)
CREATE OR REPLACE FUNCTION public.wo_ensure_workshop_pr10_indexes(p_schema TEXT)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = p_schema) THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = p_schema AND table_name = 'tyre_battery_issues'
  ) THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS idx_tbi_mrn_line_id ON %I.tyre_battery_issues (mrn_line_id) WHERE mrn_line_id IS NOT NULL',
      p_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS idx_tbi_issue_date ON %I.tyre_battery_issues (issue_date DESC)',
      p_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS idx_tbi_project_id ON %I.tyre_battery_issues (project_id) WHERE project_id IS NOT NULL',
      p_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS idx_tbi_job_id ON %I.tyre_battery_issues (job_id) WHERE job_id IS NOT NULL',
      p_schema
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS idx_tbi_source_request ON %I.tyre_battery_issues (kind, id) WHERE source = ''request''',
      p_schema
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = p_schema AND table_name = 'meter_readings'
  ) THEN
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS idx_meter_readings_asset_date_id ON %I.meter_readings (asset_id, reading_date DESC, id DESC)',
      p_schema
    );
  END IF;
END;
$$;

-- 3. Apply PR 10 indexes across all existing provisioned workshop schemas
DO $$
DECLARE
  ws_schema TEXT;
BEGIN
  FOR ws_schema IN
    SELECT DISTINCT table_schema
      FROM information_schema.tables
     WHERE table_name = 'job_cards'
       AND table_schema NOT IN ('core', 'public', 'hydraulic', 'information_schema')
       AND table_schema NOT LIKE 'pg_%'
     ORDER BY table_schema
  LOOP
    PERFORM public.wo_ensure_workshop_pr10_indexes(ws_schema);
  END LOOP;
END $$;
