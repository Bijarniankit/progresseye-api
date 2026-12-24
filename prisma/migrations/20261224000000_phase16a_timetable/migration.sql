-- Phase 16a: Timetable, Periods, Rooms, Teacher Leave & Substitutions

-- 1. Link school_invites to optional staff_profiles row
ALTER TABLE "school_invites"
  ADD COLUMN "staff_profile_id" UUID;

ALTER TABLE "school_invites"
  ADD CONSTRAINT "school_invites_school_id_staff_profile_id_fkey"
  FOREIGN KEY ("school_id", "staff_profile_id")
  REFERENCES "staff_profiles"("school_id", "id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 2. timetable_periods
CREATE TABLE "timetable_periods" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"        UUID NOT NULL,
  "academic_year_id" UUID NOT NULL,
  "name"             TEXT NOT NULL,
  "sort_order"       INTEGER NOT NULL,
  "start_minute"     INTEGER NOT NULL,
  "end_minute"       INTEGER NOT NULL,
  "is_break"         BOOLEAN NOT NULL DEFAULT false,
  "created_at"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       TIMESTAMP(3) NOT NULL,
  "deleted_at"       TIMESTAMP(3),

  CONSTRAINT "timetable_periods_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "timetable_periods_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "timetable_periods_time_range_chk" CHECK ("start_minute" >= 0 AND "start_minute" < "end_minute" AND "end_minute" <= 1440),
  CONSTRAINT "timetable_periods_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "timetable_periods_school_id_academic_year_id_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_periods_no_overlap" EXCLUDE USING gist (
    "school_id" WITH =,
    "academic_year_id" WITH =,
    int4range("start_minute", "end_minute", '[)') WITH &&
  ) WHERE ("deleted_at" IS NULL)
);

CREATE INDEX "timetable_periods_school_id_academic_year_id_idx" ON "timetable_periods"("school_id", "academic_year_id");
CREATE UNIQUE INDEX "timetable_periods_school_year_name_active_key"
  ON "timetable_periods"("school_id", "academic_year_id", lower("name"))
  WHERE "deleted_at" IS NULL;

-- 3. timetable_rooms
CREATE TABLE "timetable_rooms" (
  "id"         UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"  UUID NOT NULL,
  "name"       TEXT NOT NULL,
  "building"   TEXT,
  "capacity"   INTEGER,
  "is_active"  BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  "deleted_at" TIMESTAMP(3),

  CONSTRAINT "timetable_rooms_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "timetable_rooms_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "timetable_rooms_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "timetable_rooms_school_id_idx" ON "timetable_rooms"("school_id");
CREATE UNIQUE INDEX "timetable_rooms_school_name_active_key"
  ON "timetable_rooms"("school_id", lower("name"))
  WHERE "deleted_at" IS NULL;

-- 4. timetable_slots
CREATE TABLE "timetable_slots" (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"        UUID NOT NULL,
  "academic_year_id" UUID NOT NULL,
  "section_id"       UUID NOT NULL,
  "subject_id"       UUID NOT NULL,
  "teacher_staff_id" UUID NOT NULL,
  "room_id"          UUID,
  "period_id"        UUID NOT NULL,
  "day_of_week"      INTEGER NOT NULL,
  "effective_from"   DATE NOT NULL,
  "effective_to"     DATE NOT NULL,
  "created_at"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       TIMESTAMP(3) NOT NULL,
  "deleted_at"       TIMESTAMP(3),

  CONSTRAINT "timetable_slots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "timetable_slots_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "timetable_slots_day_chk" CHECK ("day_of_week" BETWEEN 1 AND 7),
  CONSTRAINT "timetable_slots_date_range_chk" CHECK ("effective_from" <= "effective_to"),
  CONSTRAINT "timetable_slots_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_school_id_academic_year_id_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_school_id_section_id_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_school_id_subject_id_fkey" FOREIGN KEY ("school_id", "subject_id") REFERENCES "subjects"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_school_id_teacher_staff_id_fkey" FOREIGN KEY ("school_id", "teacher_staff_id") REFERENCES "staff_profiles"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_school_id_room_id_fkey" FOREIGN KEY ("school_id", "room_id") REFERENCES "timetable_rooms"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_school_id_period_id_fkey" FOREIGN KEY ("school_id", "period_id") REFERENCES "timetable_periods"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_slots_teacher_no_overlap" EXCLUDE USING gist (
    "school_id" WITH =,
    "teacher_staff_id" WITH =,
    "day_of_week" WITH =,
    "period_id" WITH =,
    daterange("effective_from", "effective_to", '[]') WITH &&
  ) WHERE ("deleted_at" IS NULL),
  CONSTRAINT "timetable_slots_room_no_overlap" EXCLUDE USING gist (
    "school_id" WITH =,
    "room_id" WITH =,
    "day_of_week" WITH =,
    "period_id" WITH =,
    daterange("effective_from", "effective_to", '[]') WITH &&
  ) WHERE ("deleted_at" IS NULL AND "room_id" IS NOT NULL),
  CONSTRAINT "timetable_slots_section_no_overlap" EXCLUDE USING gist (
    "school_id" WITH =,
    "section_id" WITH =,
    "day_of_week" WITH =,
    "period_id" WITH =,
    daterange("effective_from", "effective_to", '[]') WITH &&
  ) WHERE ("deleted_at" IS NULL)
);

CREATE INDEX "timetable_slots_school_id_academic_year_id_section_id_idx" ON "timetable_slots"("school_id", "academic_year_id", "section_id");
CREATE INDEX "timetable_slots_school_id_teacher_staff_id_idx" ON "timetable_slots"("school_id", "teacher_staff_id");

-- 5. teacher_leave_requests
CREATE TABLE "teacher_leave_requests" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "staff_profile_id"     UUID NOT NULL,
  "requested_by_user_id" UUID NOT NULL,
  "start_date"           DATE NOT NULL,
  "end_date"             DATE NOT NULL,
  "reason"               TEXT NOT NULL,
  "status"               TEXT NOT NULL DEFAULT 'pending',
  "reviewed_by_user_id"  UUID,
  "reviewed_at"          TIMESTAMP(3),
  "review_note"          TEXT,
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,

  CONSTRAINT "teacher_leave_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "teacher_leave_requests_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "teacher_leave_requests_date_chk" CHECK ("start_date" <= "end_date"),
  CONSTRAINT "teacher_leave_requests_status_chk" CHECK ("status" IN ('pending', 'approved', 'rejected', 'cancelled', 'revoked')),
  CONSTRAINT "teacher_leave_requests_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "teacher_leave_requests_school_id_staff_profile_id_fkey" FOREIGN KEY ("school_id", "staff_profile_id") REFERENCES "staff_profiles"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "teacher_leave_requests_school_id_requested_by_user_id_fkey" FOREIGN KEY ("school_id", "requested_by_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "teacher_leave_requests_school_id_reviewed_by_user_id_fkey" FOREIGN KEY ("school_id", "reviewed_by_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "teacher_leave_requests_no_overlap" EXCLUDE USING gist (
    "school_id" WITH =,
    "staff_profile_id" WITH =,
    daterange("start_date", "end_date", '[]') WITH &&
  ) WHERE ("status" IN ('pending', 'approved'))
);

CREATE INDEX "teacher_leave_requests_school_id_staff_profile_id_status_idx" ON "teacher_leave_requests"("school_id", "staff_profile_id", "status");

-- 6. timetable_substitutions
CREATE TABLE "timetable_substitutions" (
  "id"                  UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"           UUID NOT NULL,
  "slot_id"             UUID NOT NULL,
  "period_id"           UUID NOT NULL,
  "substitute_date"     DATE NOT NULL,
  "substitute_staff_id" UUID NOT NULL,
  "leave_request_id"    UUID,
  "assigned_by_user_id" UUID NOT NULL,
  "status"              TEXT NOT NULL DEFAULT 'assigned',
  "notes"               TEXT,
  "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"          TIMESTAMP(3) NOT NULL,

  CONSTRAINT "timetable_substitutions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "timetable_substitutions_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "timetable_substitutions_school_id_slot_id_fkey" FOREIGN KEY ("school_id", "slot_id") REFERENCES "timetable_slots"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_substitutions_school_id_period_id_fkey" FOREIGN KEY ("school_id", "period_id") REFERENCES "timetable_periods"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_substitutions_school_id_substitute_staff_id_fkey" FOREIGN KEY ("school_id", "substitute_staff_id") REFERENCES "staff_profiles"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_substitutions_school_id_leave_request_id_fkey" FOREIGN KEY ("school_id", "leave_request_id") REFERENCES "teacher_leave_requests"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_substitutions_school_id_assigned_by_user_id_fkey" FOREIGN KEY ("school_id", "assigned_by_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "timetable_substitutions_status_chk" CHECK ("status" IN ('assigned', 'cancelled'))
);

CREATE INDEX "timetable_substitutions_school_id_substitute_date_idx" ON "timetable_substitutions"("school_id", "substitute_date");
CREATE INDEX "timetable_substitutions_school_id_leave_request_id_idx" ON "timetable_substitutions"("school_id", "leave_request_id");
CREATE UNIQUE INDEX "timetable_substitutions_slot_date_active_key"
  ON "timetable_substitutions"("school_id", "slot_id", "substitute_date")
  WHERE "status" = 'assigned';
CREATE UNIQUE INDEX "timetable_substitutions_staff_date_period_active_key"
  ON "timetable_substitutions"("school_id", "substitute_date", "period_id", "substitute_staff_id")
  WHERE "status" = 'assigned';

-- 7. Row-Level Security & App Role Grants on all 5 new tables
ALTER TABLE "timetable_periods" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "timetable_periods" FORCE ROW LEVEL SECURITY;
CREATE POLICY "timetable_periods_tenant_isolation" ON "timetable_periods"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "timetable_rooms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "timetable_rooms" FORCE ROW LEVEL SECURITY;
CREATE POLICY "timetable_rooms_tenant_isolation" ON "timetable_rooms"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "timetable_slots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "timetable_slots" FORCE ROW LEVEL SECURITY;
CREATE POLICY "timetable_slots_tenant_isolation" ON "timetable_slots"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "teacher_leave_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "teacher_leave_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY "teacher_leave_requests_tenant_isolation" ON "teacher_leave_requests"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

ALTER TABLE "timetable_substitutions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "timetable_substitutions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "timetable_substitutions_tenant_isolation" ON "timetable_substitutions"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "timetable_periods" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "timetable_rooms" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "timetable_slots" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "teacher_leave_requests" TO progresseye_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "timetable_substitutions" TO progresseye_app;
