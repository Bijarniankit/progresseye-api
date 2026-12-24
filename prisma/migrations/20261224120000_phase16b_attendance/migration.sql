-- Phase 16b: Attendance (Partitioned), Devices & Outbox

-- 1. School attendance_mode setting (single source of truth per school)
ALTER TABLE "schools"
  ADD COLUMN "attendance_mode" TEXT NOT NULL DEFAULT 'daily';

ALTER TABLE "schools"
  ADD CONSTRAINT "schools_attendance_mode_chk"
  CHECK ("attendance_mode" IN ('daily', 'period'));

-- 2. Partitioned attendance_records table (RANGE by attendance_date)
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

-- Create initial monthly partitions for 2026-01 through 2027-06
DO $$
DECLARE
  m_start DATE := DATE '2026-01-01';
  m_end   DATE;
  p_name  TEXT;
BEGIN
  WHILE m_start < DATE '2027-07-01' LOOP
    m_end := (m_start + INTERVAL '1 month')::DATE;
    p_name := 'attendance_records_' || to_char(m_start, 'YYYY_MM');
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "attendance_records" FOR VALUES FROM (%L) TO (%L)',
      p_name, m_start, m_end
    );
    m_start := m_end;
  END LOOP;
END $$;

-- 3. attendance_devices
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

-- 4. attendance_device_punches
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
  CONSTRAINT "attendance_device_punches_status_chk" CHECK ("status" IN ('present', 'late')),
  CONSTRAINT "attendance_device_punches_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "attendance_device_punches_school_id_device_id_fkey" FOREIGN KEY ("school_id", "device_id") REFERENCES "attendance_devices"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "attendance_device_punches_school_id_student_id_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "attendance_device_punches_school_device_idem_key"
  ON "attendance_device_punches"("school_id", "device_id", "idempotency_key");
CREATE INDEX "attendance_device_punches_school_date_idx"
  ON "attendance_device_punches"("school_id", "attendance_date");

-- 5. Row-Level Security & App Role Grants
ALTER TABLE "attendance_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_records" FORCE ROW LEVEL SECURITY;
CREATE POLICY "attendance_records_tenant_isolation" ON "attendance_records"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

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

GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_records" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_devices" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_device_punches" TO progresseye_app;
