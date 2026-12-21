-- ---------------------------------------------------------
-- Phase 15a: Academic Structure (Years, Terms, Classes, Sections, Subjects)
-- ---------------------------------------------------------

-- 1. Normalize any existing schools with multiple active academic years
--    before creating the partial unique index (keep newest updated_at/created_at/id).
WITH ranked_current AS (
    SELECT
        "id",
        ROW_NUMBER() OVER (
            PARTITION BY "school_id"
            ORDER BY "updated_at" DESC, "created_at" DESC, "id" DESC
        ) AS rn
    FROM "academic_years"
    WHERE "is_current" = true AND "deleted_at" IS NULL
)
UPDATE "academic_years" ay
SET "is_current" = false,
    "updated_at" = CURRENT_TIMESTAMP(3)
FROM ranked_current rc
WHERE ay."id" = rc."id" AND rc.rn > 1;

-- Composite unique keys on parent tables so tenant-scoped FKs include school_id
ALTER TABLE "academic_years"
    ADD CONSTRAINT "academic_years_school_id_id_key" UNIQUE ("school_id", "id");

ALTER TABLE "users"
    ADD CONSTRAINT "users_school_id_id_key" UNIQUE ("school_id", "id");

-- Enforce one active academic year per school and unique active year names per school
CREATE UNIQUE INDEX "academic_years_one_current_per_school_idx"
    ON "academic_years"("school_id")
    WHERE "is_current" = true AND "deleted_at" IS NULL;

CREATE UNIQUE INDEX "academic_years_school_id_name_active_key"
    ON "academic_years"("school_id", "name")
    WHERE "deleted_at" IS NULL;

-- 2. Terms table
CREATE TABLE "terms" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "academic_year_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "terms_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_terms_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "terms_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "terms_school_id_academic_year_id_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "terms_school_id_idx" ON "terms"("school_id");
CREATE INDEX "terms_school_id_academic_year_id_idx" ON "terms"("school_id", "academic_year_id");
CREATE UNIQUE INDEX "terms_school_year_name_active_key"
    ON "terms"("school_id", "academic_year_id", "name")
    WHERE "deleted_at" IS NULL;

ALTER TABLE "terms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "terms" FORCE ROW LEVEL SECURITY;
CREATE POLICY "terms_tenant_isolation" ON "terms"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);
ALTER TABLE "terms" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "terms" TO progresseye_app;
GRANT SELECT ON "terms" TO progresseye_ro, progresseye_owner;

-- 3. Classes table
CREATE TABLE "classes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "classes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "classes_school_id_id_key" UNIQUE ("school_id", "id"),
    CONSTRAINT "chk_classes_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "classes_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE
);

CREATE INDEX "classes_school_id_idx" ON "classes"("school_id");
CREATE UNIQUE INDEX "classes_school_id_name_active_key"
    ON "classes"("school_id", "name")
    WHERE "deleted_at" IS NULL;

ALTER TABLE "classes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "classes" FORCE ROW LEVEL SECURITY;
CREATE POLICY "classes_tenant_isolation" ON "classes"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);
ALTER TABLE "classes" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "classes" TO progresseye_app;
GRANT SELECT ON "classes" TO progresseye_ro, progresseye_owner;

-- 4. Sections table
CREATE TABLE "sections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "academic_year_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "capacity" INTEGER,
    "class_teacher_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "sections_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sections_school_id_id_key" UNIQUE ("school_id", "id"),
    CONSTRAINT "chk_sections_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "sections_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "sections_school_id_academic_year_id_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "sections_school_id_class_id_fkey" FOREIGN KEY ("school_id", "class_id") REFERENCES "classes"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "sections_school_id_class_teacher_user_id_fkey" FOREIGN KEY ("school_id", "class_teacher_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "sections_school_id_idx" ON "sections"("school_id");
CREATE INDEX "sections_school_id_academic_year_id_class_id_idx" ON "sections"("school_id", "academic_year_id", "class_id");
CREATE UNIQUE INDEX "sections_school_year_class_name_active_key"
    ON "sections"("school_id", "academic_year_id", "class_id", "name")
    WHERE "deleted_at" IS NULL;

ALTER TABLE "sections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "sections" FORCE ROW LEVEL SECURITY;
CREATE POLICY "sections_tenant_isolation" ON "sections"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);
ALTER TABLE "sections" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "sections" TO progresseye_app;
GRANT SELECT ON "sections" TO progresseye_ro, progresseye_owner;

-- 5. Subjects table
CREATE TABLE "subjects" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "is_elective" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "subjects_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "subjects_school_id_id_key" UNIQUE ("school_id", "id"),
    CONSTRAINT "chk_subjects_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "subjects_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE
);

CREATE INDEX "subjects_school_id_idx" ON "subjects"("school_id");
CREATE UNIQUE INDEX "subjects_school_id_code_active_key"
    ON "subjects"("school_id", "code")
    WHERE "deleted_at" IS NULL;

ALTER TABLE "subjects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "subjects" FORCE ROW LEVEL SECURITY;
CREATE POLICY "subjects_tenant_isolation" ON "subjects"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);
ALTER TABLE "subjects" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "subjects" TO progresseye_app;
GRANT SELECT ON "subjects" TO progresseye_ro, progresseye_owner;

-- 6. Section-Subjects link table
CREATE TABLE "section_subjects" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "section_id" UUID NOT NULL,
    "subject_id" UUID NOT NULL,
    "teacher_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "section_subjects_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_section_subjects_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "section_subjects_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "section_subjects_school_id_section_id_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "section_subjects_school_id_subject_id_fkey" FOREIGN KEY ("school_id", "subject_id") REFERENCES "subjects"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "section_subjects_school_id_teacher_user_id_fkey" FOREIGN KEY ("school_id", "teacher_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT
);

CREATE INDEX "section_subjects_school_id_idx" ON "section_subjects"("school_id");
CREATE INDEX "section_subjects_school_id_section_id_idx" ON "section_subjects"("school_id", "section_id");
CREATE INDEX "section_subjects_school_id_subject_id_idx" ON "section_subjects"("school_id", "subject_id");
CREATE UNIQUE INDEX "section_subjects_school_section_subject_active_key"
    ON "section_subjects"("school_id", "section_id", "subject_id")
    WHERE "deleted_at" IS NULL;

ALTER TABLE "section_subjects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "section_subjects" FORCE ROW LEVEL SECURITY;
CREATE POLICY "section_subjects_tenant_isolation" ON "section_subjects"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);
ALTER TABLE "section_subjects" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "section_subjects" TO progresseye_app;
GRANT SELECT ON "section_subjects" TO progresseye_ro, progresseye_owner;
