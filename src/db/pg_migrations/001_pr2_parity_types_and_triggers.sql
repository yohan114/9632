-- PR 2: PostgreSQL Schema Parity, Actor Column Type Fixes, and Mandatory PL/pgSQL Triggers
-- Idempotent migration applied under pg_advisory_xact_lock by src/db/postgres_migrate.js.

-- 1. Fix mistyped BOOLEAN actor column: outsourcing_requests.cancelled_by -> BIGINT
DO $$
DECLARE
  s TEXT;
BEGIN
  FOREACH s IN ARRAY ARRAY['core', 'cw', 'mtr'] LOOP
    IF EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = s
         AND table_name = 'outsourcing_requests'
         AND column_name = 'cancelled_by'
         AND data_type = 'boolean'
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I.outsourcing_requests ALTER COLUMN cancelled_by TYPE BIGINT USING NULL::BIGINT',
        s
      );
    END IF;
  END LOOP;
END $$;

-- 2. Restore cw <-> mtr table parity (legacy guard: only copy if legacy core-duplicated tables exist in cw)
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['dual_auth_requests', 'user_approval_limits', 'user_workshops'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'cw' AND table_name = t
    ) THEN
      EXECUTE format('CREATE TABLE IF NOT EXISTS mtr.%I (LIKE cw.%I INCLUDING ALL)', t, t);
    END IF;
  END LOOP;
END $$;

-- 3. Append-only stock_transactions immutability trigger functions
CREATE OR REPLACE FUNCTION public.wo_block_stock_transactions_update()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'stock_transactions is immutable; post an ADJUSTMENT or RETURN_IN instead'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_block_stock_transactions_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'stock_transactions is immutable and cannot be deleted'
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Attach stock_transactions immutability triggers on core
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'core' AND table_name = 'stock_transactions'
  ) THEN
    DROP TRIGGER IF EXISTS trg_stock_transactions_no_update ON core.stock_transactions;
    CREATE TRIGGER trg_stock_transactions_no_update
      BEFORE UPDATE ON core.stock_transactions
      FOR EACH ROW EXECUTE FUNCTION public.wo_block_stock_transactions_update();

    DROP TRIGGER IF EXISTS trg_stock_transactions_no_delete ON core.stock_transactions;
    CREATE TRIGGER trg_stock_transactions_no_delete
      BEFORE DELETE ON core.stock_transactions
      FOR EACH ROW EXECUTE FUNCTION public.wo_block_stock_transactions_delete();
  END IF;
END $$;

-- 4. Hydraulic Labour Bills: all 7 database-level immutability triggers
CREATE OR REPLACE FUNCTION public.wo_hyd_lba_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Labour bill approval records are immutable'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_hyd_lb_no_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Labour bills can never be deleted'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_hyd_lb_closed_locked()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'A closed labour bill is sealed and cannot be changed'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_hyd_lbi_insert_locked()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  bill_status TEXT;
BEGIN
  SELECT "Status" INTO bill_status
    FROM hydraulic."LabourBills"
   WHERE "BillID" = NEW."BillID";
  IF bill_status IS NOT NULL AND bill_status NOT IN ('GENERATED', 'RETURNED') THEN
    RAISE EXCEPTION 'Labour bill items are locked once the bill is certified'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_hyd_lbi_update_locked()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Labour bill items cannot be edited'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_hyd_lbi_delete_locked()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  bill_status TEXT;
BEGIN
  SELECT "Status" INTO bill_status
    FROM hydraulic."LabourBills"
   WHERE "BillID" = OLD."BillID";
  IF bill_status IS NOT NULL AND bill_status NOT IN ('GENERATED', 'RETURNED') THEN
    RAISE EXCEPTION 'Labour bill items are locked once the bill is certified'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'hydraulic' AND table_name = 'LabourBillApprovals'
  ) THEN
    DROP TRIGGER IF EXISTS trg_lba_no_update ON hydraulic."LabourBillApprovals";
    CREATE TRIGGER trg_lba_no_update
      BEFORE UPDATE ON hydraulic."LabourBillApprovals"
      FOR EACH ROW EXECUTE FUNCTION public.wo_hyd_lba_immutable();

    DROP TRIGGER IF EXISTS trg_lba_no_delete ON hydraulic."LabourBillApprovals";
    CREATE TRIGGER trg_lba_no_delete
      BEFORE DELETE ON hydraulic."LabourBillApprovals"
      FOR EACH ROW EXECUTE FUNCTION public.wo_hyd_lba_immutable();
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'hydraulic' AND table_name = 'LabourBills'
  ) THEN
    DROP TRIGGER IF EXISTS trg_lb_no_delete ON hydraulic."LabourBills";
    CREATE TRIGGER trg_lb_no_delete
      BEFORE DELETE ON hydraulic."LabourBills"
      FOR EACH ROW EXECUTE FUNCTION public.wo_hyd_lb_no_delete();

    DROP TRIGGER IF EXISTS trg_lb_closed_locked ON hydraulic."LabourBills";
    CREATE TRIGGER trg_lb_closed_locked
      BEFORE UPDATE ON hydraulic."LabourBills"
      FOR EACH ROW
      WHEN (OLD."Status" = 'CLOSED')
      EXECUTE FUNCTION public.wo_hyd_lb_closed_locked();
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'hydraulic' AND table_name = 'LabourBillItems'
  ) THEN
    DROP TRIGGER IF EXISTS trg_lbi_insert_locked ON hydraulic."LabourBillItems";
    CREATE TRIGGER trg_lbi_insert_locked
      BEFORE INSERT ON hydraulic."LabourBillItems"
      FOR EACH ROW EXECUTE FUNCTION public.wo_hyd_lbi_insert_locked();

    DROP TRIGGER IF EXISTS trg_lbi_update_locked ON hydraulic."LabourBillItems";
    CREATE TRIGGER trg_lbi_update_locked
      BEFORE UPDATE ON hydraulic."LabourBillItems"
      FOR EACH ROW EXECUTE FUNCTION public.wo_hyd_lbi_update_locked();

    DROP TRIGGER IF EXISTS trg_lbi_delete_locked ON hydraulic."LabourBillItems";
    CREATE TRIGGER trg_lbi_delete_locked
      BEFORE DELETE ON hydraulic."LabourBillItems"
      FOR EACH ROW EXECUTE FUNCTION public.wo_hyd_lbi_delete_locked();
  END IF;
END $$;

-- 5. Workshop store defaulting & physical_store_id <-> store_id sync triggers
CREATE OR REPLACE FUNCTION public.wo_default_mrn_target_store()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.target_store_location_id IS NULL THEN
    NEW.target_store_location_id := COALESCE(
      (SELECT store_location_id FROM core.store_location_mappings WHERE legacy_store_id = NEW.workshop_id LIMIT 1),
      (SELECT id FROM core.store_locations WHERE workshop_id = NEW.workshop_id AND active = TRUE ORDER BY is_default DESC, id ASC LIMIT 1),
      (SELECT id FROM core.store_locations WHERE id = 2 LIMIT 1)
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_default_mrnl_target_store()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  parent_store BIGINT;
BEGIN
  IF NEW.target_store_location_id IS NULL AND NEW.mrn_id IS NOT NULL THEN
    EXECUTE format('SELECT target_store_location_id FROM %I.mrn WHERE id = $1', TG_TABLE_SCHEMA)
      INTO parent_store
      USING NEW.mrn_id;
    NEW.target_store_location_id := parent_store;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_sync_phys_store()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.physical_store_id IS NULL AND NEW.store_id IS NOT NULL THEN
    NEW.physical_store_id := COALESCE(
      (SELECT store_location_id FROM core.store_location_mappings WHERE legacy_store_id = NEW.store_id LIMIT 1),
      (SELECT id FROM core.store_locations WHERE workshop_id = NEW.store_id AND active = TRUE ORDER BY is_default DESC, id ASC LIMIT 1),
      CASE WHEN NEW.store_id = 1 THEN (SELECT id FROM core.store_locations WHERE id = 2 LIMIT 1) ELSE NULL END
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.wo_sync_leg_store()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.store_id IS NULL AND NEW.physical_store_id IS NOT NULL THEN
    NEW.store_id := COALESCE(
      (SELECT legacy_store_id FROM core.store_location_mappings WHERE store_location_id = NEW.physical_store_id LIMIT 1),
      (SELECT workshop_id FROM core.store_locations WHERE id = NEW.physical_store_id LIMIT 1),
      1
    );
  END IF;
  RETURN NEW;
END;
$$;

-- Reusable helper to attach all workshop-level triggers to cw, mtr, or any dynamically provisioned workshop schema
CREATE OR REPLACE FUNCTION public.wo_attach_workshop_triggers(target_schema TEXT)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  t TEXT;
  sync_tables TEXT[] := ARRAY[
    'grn',
    'issues',
    'general_item_txns',
    'stock_ledger',
    'tyre_battery_issues',
    'service_jobs',
    'store_counts',
    'stock_moves'
  ];
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = target_schema AND table_name = 'stock_transactions'
  ) THEN
    EXECUTE format('DROP TRIGGER IF EXISTS trg_stock_transactions_no_update ON %I.stock_transactions', target_schema);
    EXECUTE format(
      'CREATE TRIGGER trg_stock_transactions_no_update BEFORE UPDATE ON %I.stock_transactions FOR EACH ROW EXECUTE FUNCTION public.wo_block_stock_transactions_update()',
      target_schema
    );
    EXECUTE format('DROP TRIGGER IF EXISTS trg_stock_transactions_no_delete ON %I.stock_transactions', target_schema);
    EXECUTE format(
      'CREATE TRIGGER trg_stock_transactions_no_delete BEFORE DELETE ON %I.stock_transactions FOR EACH ROW EXECUTE FUNCTION public.wo_block_stock_transactions_delete()',
      target_schema
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = target_schema AND table_name = 'mrn'
  ) THEN
    EXECUTE format('DROP TRIGGER IF EXISTS trg_mrn_target_store ON %I.mrn', target_schema);
    EXECUTE format(
      'CREATE TRIGGER trg_mrn_target_store BEFORE INSERT ON %I.mrn FOR EACH ROW WHEN (NEW.target_store_location_id IS NULL) EXECUTE FUNCTION public.wo_default_mrn_target_store()',
      target_schema
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = target_schema AND table_name = 'mrn_lines'
  ) THEN
    EXECUTE format('DROP TRIGGER IF EXISTS trg_mrnl_target_store ON %I.mrn_lines', target_schema);
    EXECUTE format(
      'CREATE TRIGGER trg_mrnl_target_store BEFORE INSERT ON %I.mrn_lines FOR EACH ROW WHEN (NEW.target_store_location_id IS NULL) EXECUTE FUNCTION public.wo_default_mrnl_target_store()',
      target_schema
    );
  END IF;

  FOREACH t IN ARRAY sync_tables LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
       WHERE table_schema = target_schema AND table_name = t
    ) THEN
      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', 'trg_' || t || '_phys_store', target_schema, t);
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE INSERT ON %I.%I FOR EACH ROW WHEN (NEW.physical_store_id IS NULL AND NEW.store_id IS NOT NULL) EXECUTE FUNCTION public.wo_sync_phys_store()',
        'trg_' || t || '_phys_store', target_schema, t
      );

      EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', 'trg_' || t || '_leg_store', target_schema, t);
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE INSERT ON %I.%I FOR EACH ROW WHEN (NEW.store_id IS NULL AND NEW.physical_store_id IS NOT NULL) EXECUTE FUNCTION public.wo_sync_leg_store()',
        'trg_' || t || '_leg_store', target_schema, t
      );
    END IF;
  END LOOP;
END;
$$;

SELECT public.wo_attach_workshop_triggers('cw');
SELECT public.wo_attach_workshop_triggers('mtr');
