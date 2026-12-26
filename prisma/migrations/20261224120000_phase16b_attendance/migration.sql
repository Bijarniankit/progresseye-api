-- Phase 16b: Attendance (Partitioned), Devices & Outbox

-- 1. School attendance_mode setting (single source of truth per school)
ALTER TABLE "schools"
  ADD COLUMN "attendance_mode" TEXT NOT NULL DEFAULT 'daily';

ALTER TABLE "schools"
  ADD CONSTRAINT "schools_attendance_mode_chk"
  CHECK ("attendance_mode" IN ('daily', 'period'));

-- 2. Student device card mapping & Outbox dedupe key
ALTER TABLE "students"
  ADD COLUMN "device_card_id" TEXT;

CREATE UNIQUE INDEX "students_school_device_card_id_key"
  ON "students"("school_id", "device_card_id")
  WHERE "deleted_at" IS NULL AND "device_card_id" IS NOT NULL;

ALTER TABLE "outbox_events"
  ADD COLUMN "dedupe_key" TEXT;

CREATE INDEX "outbox_events_school_dedupe_idx"
  ON "outbox_events"("school_id", "dedupe_key")
  WHERE "dedupe_key" IS NOT NULL;

-- 3. Partitioned attendance_records table (RANGE by attendance_date)
CREATE TABLE "attendance_records" (
  "id"                UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"         UUID NOT NULL,
  "academic_year_id"  UUID NOT NULL,
  "section_id"        UUID NOT NULL,
  "student_id"        UUID NOT NULL,
  "period_id"         UUID,
  "attendance_date"   DATE NOT NULL,
  "status"            TEXT NOT NULL,
  "source"            TEXT NOT NULL DEFAULT 'manual',
  "marked_by_user_id" UUID,
  "override_reason"   TEXT,
  "remarks"           TEXT,
  "version"           INTEGER NOT NULL DEFAULT 1,
  "created_at"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"        TIMESTAMP(3) NOT NULL,

  CONSTRAINT "attendance_records_pkey" PRIMARY KEY ("id", "attendance_date"),
  CONSTRAINT "attendance_records_status_chk" CHECK ("status" IN ('present', 'absent', 'late', 'leave')),
  CONSTRAINT "attendance_records_source_chk" CHECK ("source" IN ('manual', 'device')),
  CONSTRAINT "attendance_records_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "attendance_records_school_id_academic_year_id_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "attendance_records_school_id_section_id_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "attendance_records_school_id_student_id_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "attendance_records_school_id_period_id_fkey" FOREIGN KEY ("school_id", "period_id") REFERENCES "timetable_periods"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "attendance_records_school_id_marked_by_user_id_fkey" FOREIGN KEY ("school_id", "marked_by_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
) PARTITION BY RANGE ("attendance_date");

CREATE INDEX "attendance_records_school_section_date_idx" ON "attendance_records"("school_id", "section_id", "attendance_date");
CREATE INDEX "attendance_records_school_student_date_idx" ON "attendance_records"("school_id", "student_id", "attendance_date");
CREATE UNIQUE INDEX "attendance_records_daily_uniq"
  ON "attendance_records"("school_id", "student_id", "attendance_date")
  WHERE "period_id" IS NULL;
CREATE UNIQUE INDEX "attendance_records_period_uniq"
  ON "attendance_records"("school_id", "student_id", "attendance_date", "period_id")
  WHERE "period_id" IS NOT NULL;

ALTER TABLE "attendance_records" OWNER TO progresseye_owner;
ALTER TABLE "attendance_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_records" FORCE ROW LEVEL SECURITY;
CREATE POLICY "attendance_records_tenant_isolation" ON "attendance_records"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_records" TO progresseye_app;

-- 4. Narrow SECURITY DEFINER partition helper (owned by progresseye_owner, callable by progresseye_app)
CREATE OR REPLACE FUNCTION ensure_attendance_partition(p_month_start DATE)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start DATE := date_trunc('month', p_month_start)::DATE;
  v_end   DATE := (v_start + INTERVAL '1 month')::DATE;
  v_name  TEXT := 'attendance_records_' || to_char(v_start, 'YYYY_MM');
BEGIN
  IF to_regclass(format('public.%I', v_name)) IS NULL THEN
    EXECUTE format(
      'CREATE TABLE %I PARTITION OF "attendance_records" FOR VALUES FROM (%L) TO (%L)',
      v_name, v_start, v_end
    );
    EXECUTE format('ALTER TABLE %I OWNER TO progresseye_owner', v_name);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', v_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', v_name);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ("school_id" = NULLIF(current_setting(''app.current_school_id'', true), '''')::uuid) WITH CHECK ("school_id" = NULLIF(current_setting(''app.current_school_id'', true), '''')::uuid)',
      v_name || '_tenant_isolation', v_name
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO progresseye_app', v_name);
  END IF;
  RETURN v_name;
END;
$$;

ALTER FUNCTION ensure_attendance_partition(DATE) OWNER TO progresseye_owner;
REVOKE ALL ON FUNCTION ensure_attendance_partition(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_attendance_partition(DATE) TO progresseye_app;

-- Create initial monthly partitions for 2026-01 through 2027-06 with ownership + forced RLS
DO $$
DECLARE
  m_start DATE := DATE '2026-01-01';
BEGIN
  WHILE m_start < DATE '2027-07-01' LOOP
    PERFORM ensure_attendance_partition(m_start);
    m_start := (m_start + INTERVAL '1 month')::DATE;
  END LOOP;
END $$;

-- 5. attendance_devices
CREATE TABLE "attendance_devices" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "name"                 TEXT NOT NULL,
  "location"             TEXT,
  "primary_secret_enc"   TEXT NOT NULL,
  "secondary_secret_enc" TEXT,
  "is_active"            BOOLEAN NOT NULL DEFAULT true,
  "last_seen_at"         TIMESTAMP(3),
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,
  "deleted_at"           TIMESTAMP(3),

  CONSTRAINT "attendance_devices_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "attendance_devices_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "attendance_devices_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "attendance_devices_school_id_idx" ON "attendance_devices"("school_id");
ALTER TABLE "attendance_devices" OWNER TO progresseye_owner;

-- 6. attendance_device_punches (present only)
CREATE TABLE "attendance_device_punches" (
  "id"              UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"       UUID NOT NULL,
  "device_id"       UUID NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "student_id"      UUID NOT NULL,
  "punched_at"      TIMESTAMP(3) NOT NULL,
  "attendance_date" DATE NOT NULL,
  "status"          TEXT NOT NULL,
  "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "attendance_device_punches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "attendance_device_punches_status_chk" CHECK ("status" = 'present'),
  CONSTRAINT "attendance_device_punches_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "attendance_device_punches_school_id_device_id_fkey" FOREIGN KEY ("school_id", "device_id") REFERENCES "attendance_devices"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "attendance_device_punches_school_id_student_id_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "attendance_device_punches_school_device_idem_key"
  ON "attendance_device_punches"("school_id", "device_id", "idempotency_key");
CREATE INDEX "attendance_device_punches_school_date_idx"
  ON "attendance_device_punches"("school_id", "attendance_date");
ALTER TABLE "attendance_device_punches" OWNER TO progresseye_owner;

-- 7. attendance_device_unknown_punches
CREATE TABLE "attendance_device_unknown_punches" (
  "id"              UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"       UUID NOT NULL,
  "device_id"       UUID NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "device_user_id"  TEXT NOT NULL,
  "punched_at"      TIMESTAMP(3) NOT NULL,
  "created_at"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "attendance_device_unknown_punches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "attendance_device_unknown_punches_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "attendance_device_unknown_punches_school_id_device_id_fkey" FOREIGN KEY ("school_id", "device_id") REFERENCES "attendance_devices"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "attendance_device_unknown_punches_school_device_idem_key"
  ON "attendance_device_unknown_punches"("school_id", "device_id", "idempotency_key");
CREATE INDEX "attendance_device_unknown_punches_school_created_idx"
  ON "attendance_device_unknown_punches"("school_id", "created_at");
ALTER TABLE "attendance_device_unknown_punches" OWNER TO progresseye_owner;

-- 8. attendance_bulk_requests
CREATE TABLE "attendance_bulk_requests" (
  "id"                  UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"           UUID NOT NULL,
  "client_request_id"   UUID NOT NULL,
  "actor_user_id"       UUID NOT NULL,
  "request_hash"        TEXT NOT NULL,
  "section_id"          UUID NOT NULL,
  "attendance_date"     DATE NOT NULL,
  "period_id"           UUID,
  "marked_count"        INTEGER NOT NULL,
  "absent_outbox_count" INTEGER NOT NULL,
  "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "attendance_bulk_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "attendance_bulk_requests_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "attendance_bulk_requests_school_client_req_key"
  ON "attendance_bulk_requests"("school_id", "client_request_id");
ALTER TABLE "attendance_bulk_requests" OWNER TO progresseye_owner;

-- 9. Row-Level Security & App Role Grants
ALTER TABLE "attendance_devices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_devices" FORCE ROW LEVEL SECURITY;
CREATE POLICY "attendance_devices_tenant_isolation" ON "attendance_devices"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "attendance_device_punches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_device_punches" FORCE ROW LEVEL SECURITY;
CREATE POLICY "attendance_device_punches_tenant_isolation" ON "attendance_device_punches"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "attendance_device_unknown_punches" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_device_unknown_punches" FORCE ROW LEVEL SECURITY;
CREATE POLICY "attendance_device_unknown_punches_tenant_isolation" ON "attendance_device_unknown_punches"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "attendance_bulk_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_bulk_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "attendance_bulk_requests_tenant_isolation" ON "attendance_bulk_requests"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_devices" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_device_punches" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_device_unknown_punches" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_bulk_requests" TO progresseye_app;
