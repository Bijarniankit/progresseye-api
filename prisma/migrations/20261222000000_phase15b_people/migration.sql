-- ---------------------------------------------------------
-- Phase 15b: People (Staff, Students, Guardians, Enrollments, Photos)
-- ---------------------------------------------------------

-- 1. Staff Profiles
CREATE TABLE "staff_profiles" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "user_id" UUID,
    "first_name" TEXT NOT NULL,
    "last_name" TEXT NOT NULL,
    "employee_code" TEXT,
    "designation" TEXT NOT NULL,
    "department" TEXT,
    "employment_type" TEXT,
    "joining_date" DATE,
    "qualifications" JSONB,
    "notes" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "staff_profiles_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "staff_profiles_school_id_id_key" UNIQUE ("school_id", "id"),
    CONSTRAINT "chk_staff_profiles_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "staff_profiles_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "staff_profiles_school_id_user_id_fkey" FOREIGN KEY ("school_id", "user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "staff_profiles_school_id_idx" ON "staff_profiles"("school_id");
CREATE UNIQUE INDEX "staff_profiles_school_user_active_key"
    ON "staff_profiles"("school_id", "user_id")
    WHERE "user_id" IS NOT NULL AND "deleted_at" IS NULL;
CREATE UNIQUE INDEX "staff_profiles_school_emp_code_active_key"
    ON "staff_profiles"("school_id", "employee_code")
    WHERE "employee_code" IS NOT NULL AND "deleted_at" IS NULL;

-- 2. Students
CREATE TABLE "students" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "user_id" UUID,
    "admission_number" TEXT NOT NULL,
    "first_name" TEXT NOT NULL,
    "last_name" TEXT NOT NULL,
    "date_of_birth" DATE NOT NULL,
    "gender" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "photo_key" TEXT,
    "photo_thumb_key" TEXT,
    "photo_status" TEXT NOT NULL DEFAULT 'none',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "students_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "students_school_id_id_key" UNIQUE ("school_id", "id"),
    CONSTRAINT "chk_students_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "chk_students_status" CHECK (status IN ('applied', 'active', 'transferred', 'graduated', 'withdrawn')),
    CONSTRAINT "chk_students_photo_status" CHECK (photo_status IN ('none', 'pending', 'ready', 'failed')),
    CONSTRAINT "students_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "students_school_id_user_id_fkey" FOREIGN KEY ("school_id", "user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "students_school_id_idx" ON "students"("school_id");
CREATE UNIQUE INDEX "students_school_admission_active_key"
    ON "students"("school_id", "admission_number")
    WHERE "deleted_at" IS NULL;
CREATE UNIQUE INDEX "students_school_user_active_key"
    ON "students"("school_id", "user_id")
    WHERE "user_id" IS NOT NULL AND "deleted_at" IS NULL;

-- 3. Guardians
CREATE TABLE "guardians" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "user_id" UUID,
    "first_name" TEXT NOT NULL,
    "last_name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "address" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "guardians_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "guardians_school_id_id_key" UNIQUE ("school_id", "id"),
    CONSTRAINT "chk_guardians_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "guardians_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "guardians_school_id_user_id_fkey" FOREIGN KEY ("school_id", "user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "guardians_school_id_idx" ON "guardians"("school_id");
CREATE UNIQUE INDEX "guardians_school_user_active_key"
    ON "guardians"("school_id", "user_id")
    WHERE "user_id" IS NOT NULL AND "deleted_at" IS NULL;

-- 4. Student-Guardian Links
CREATE TABLE "student_guardians" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "guardian_id" UUID NOT NULL,
    "relationship" TEXT NOT NULL,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "has_portal_access" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "student_guardians_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_student_guardians_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "student_guardians_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "student_guardians_school_id_student_id_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "student_guardians_school_id_guardian_id_fkey" FOREIGN KEY ("school_id", "guardian_id") REFERENCES "guardians"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "student_guardians_school_id_idx" ON "student_guardians"("school_id");
CREATE INDEX "student_guardians_school_student_idx" ON "student_guardians"("school_id", "student_id");
CREATE INDEX "student_guardians_school_guardian_idx" ON "student_guardians"("school_id", "guardian_id");
CREATE UNIQUE INDEX "student_guardians_active_link_key"
    ON "student_guardians"("school_id", "student_id", "guardian_id")
    WHERE "deleted_at" IS NULL;

-- 5. Enrollments
CREATE TABLE "enrollments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "academic_year_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "roll_number" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'active',
    "enrolled_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "enrollments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_enrollments_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "chk_enrollments_status" CHECK (status IN ('active', 'promoted', 'transferred', 'graduated', 'withdrawn', 'reassigned')),
    CONSTRAINT "enrollments_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "enrollments_school_id_student_id_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "enrollments_school_id_academic_year_id_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "enrollments_school_id_section_id_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "enrollments_school_id_idx" ON "enrollments"("school_id");
CREATE INDEX "enrollments_school_year_section_idx" ON "enrollments"("school_id", "academic_year_id", "section_id");
CREATE INDEX "enrollments_school_student_idx" ON "enrollments"("school_id", "student_id");
CREATE UNIQUE INDEX "enrollments_one_active_per_student_year_key"
    ON "enrollments"("school_id", "student_id", "academic_year_id")
    WHERE "status" = 'active' AND "deleted_at" IS NULL;
CREATE UNIQUE INDEX "enrollments_unique_roll_per_section_key"
    ON "enrollments"("school_id", "section_id", "roll_number")
    WHERE "status" = 'active' AND "roll_number" IS NOT NULL AND "deleted_at" IS NULL;

-- 6. Parent Connection Requests
CREATE TABLE "parent_connection_requests" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "parent_user_id" UUID NOT NULL,
    "submitted_admission_number" TEXT NOT NULL,
    "submitted_date_of_birth" DATE NOT NULL,
    "relationship" TEXT NOT NULL,
    "matched_student_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reviewed_by_user_id" UUID,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT "parent_connection_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_parent_conn_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "chk_parent_conn_status" CHECK (status IN ('pending', 'approved', 'rejected')),
    CONSTRAINT "parent_conn_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "parent_conn_school_id_parent_user_id_fkey" FOREIGN KEY ("school_id", "parent_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "parent_conn_school_id_student_id_fkey" FOREIGN KEY ("school_id", "matched_student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "parent_conn_school_id_reviewer_id_fkey" FOREIGN KEY ("school_id", "reviewed_by_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "parent_connection_requests_school_id_idx" ON "parent_connection_requests"("school_id");
CREATE INDEX "parent_connection_requests_school_status_idx" ON "parent_connection_requests"("school_id", "status");

-- 7. Photo Upload Intents
CREATE TABLE "photo_upload_intents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "object_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "max_size_bytes" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT "photo_upload_intents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_photo_intents_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "chk_photo_intents_status" CHECK (status IN ('pending', 'confirmed', 'completed', 'failed', 'expired')),
    CONSTRAINT "photo_intents_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "photo_intents_school_id_student_id_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE CASCADE
);

CREATE INDEX "photo_upload_intents_school_id_idx" ON "photo_upload_intents"("school_id");
CREATE INDEX "photo_upload_intents_status_expires_idx" ON "photo_upload_intents"("status", "expires_at");

-- 8. Row-Level Security & Privileges for progresseye_app
DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'staff_profiles',
        'students',
        'guardians',
        'student_guardians',
        'enrollments',
        'parent_connection_requests',
        'photo_upload_intents'
    ]
    LOOP
        EXECUTE format('ALTER TABLE %I OWNER TO progresseye_owner;', tbl);
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I;', tbl || '_tenant_isolation', tbl);
        EXECUTE format(
            'CREATE POLICY %I ON %I FOR ALL TO progresseye_app USING (school_id = NULLIF(current_setting(''app.current_school_id'', true), '''')::uuid) WITH CHECK (school_id = NULLIF(current_setting(''app.current_school_id'', true), '''')::uuid);',
            tbl || '_tenant_isolation',
            tbl
        );
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO progresseye_app;', tbl);
    END LOOP;
END
$$;
