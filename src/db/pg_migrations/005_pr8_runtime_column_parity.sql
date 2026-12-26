-- PR 8 CI live PostgreSQL 16 runtime column parity migration.
-- Idempotent: adds missing runtime columns on workshop `mechanics` & `mechanic_attendance`
-- tables and `core.fuel_tank_transfers` that were introduced after baseline generation.

-- 1. Fuel tank transfers MRN & request document columns (core.fuel_tank_transfers)
ALTER TABLE core.fuel_tank_transfers ADD COLUMN IF NOT EXISTS mrn_no TEXT;
ALTER TABLE core.fuel_tank_transfers ADD COLUMN IF NOT EXISTS requested_date TEXT;
ALTER TABLE core.fuel_tank_transfers ADD COLUMN IF NOT EXISTS request_doc_name TEXT;
ALTER TABLE core.fuel_tank_transfers ADD COLUMN IF NOT EXISTS request_doc_mime TEXT;
ALTER TABLE core.fuel_tank_transfers ADD COLUMN IF NOT EXISTS request_doc_path TEXT;

-- 2. Workshop mechanics & mechanic_attendance parity columns across cw, mtr, and all dynamic schemas
CREATE OR REPLACE FUNCTION public.wo_ensure_workshop_pr8_parity(p_schema TEXT)
RETURNS VOID AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = p_schema AND table_name = 'mechanics'
  ) THEN
    EXECUTE format('ALTER TABLE %I.mechanics ADD COLUMN IF NOT EXISTS worker_type TEXT NOT NULL DEFAULT ''labour''', p_schema);
    EXECUTE format('ALTER TABLE %I.mechanics ADD COLUMN IF NOT EXISTS designation TEXT', p_schema);
    EXECUTE format('ALTER TABLE %I.mechanics ADD COLUMN IF NOT EXISTS salary_basis TEXT NOT NULL DEFAULT ''hourly''', p_schema);
    EXECUTE format('ALTER TABLE %I.mechanics ADD COLUMN IF NOT EXISTS monthly_salary NUMERIC(14,2)', p_schema);
    EXECUTE format('ALTER TABLE %I.mechanics ADD COLUMN IF NOT EXISTS daily_rate NUMERIC(14,2)', p_schema);
    EXECUTE format('ALTER TABLE %I.mechanics ADD COLUMN IF NOT EXISTS ot_rate NUMERIC(14,2)', p_schema);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = p_schema AND table_name = 'mechanic_attendance'
  ) THEN
    EXECUTE format('ALTER TABLE %I.mechanic_attendance ADD COLUMN IF NOT EXISTS ot_hours NUMERIC(10,2) NOT NULL DEFAULT 0', p_schema);
  END IF;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  ws_schema TEXT;
BEGIN
  FOR ws_schema IN
    SELECT DISTINCT table_schema
      FROM information_schema.tables
     WHERE table_name = 'mechanics'
       AND table_schema NOT IN ('core', 'public', 'hydraulic', 'information_schema')
       AND table_schema NOT LIKE 'pg_%'
     ORDER BY table_schema
  LOOP
    PERFORM public.wo_ensure_workshop_pr8_parity(ws_schema);
  END LOOP;
END $$;
