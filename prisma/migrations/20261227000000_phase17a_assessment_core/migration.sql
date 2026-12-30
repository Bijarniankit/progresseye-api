-- Phase 17a: Assessment Core (Grading Schemes, Exams, Schedules, Marks, Moderations, Disputes, Results)

-- 0. Add composite unique key on terms(school_id, id) for composite tenant FKs
ALTER TABLE "terms"
  ADD CONSTRAINT "terms_school_id_id_key" UNIQUE ("school_id", "id");

-- 1. Grading Schemes & Lower-Bound Bands
CREATE TABLE "grading_schemes" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "name"                 TEXT NOT NULL,
  "template_source"      TEXT NOT NULL DEFAULT 'custom',
  "is_starting_template" BOOLEAN NOT NULL DEFAULT false,
  "pass_percentage"      DECIMAL(5, 2) NOT NULL,
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,
  "deleted_at"           TIMESTAMP(3),

  CONSTRAINT "grading_schemes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "grading_schemes_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "grading_schemes_template_source_chk" CHECK ("template_source" IN ('cbse_style', 'icse_style', 'custom')),
  CONSTRAINT "grading_schemes_pass_pct_chk" CHECK ("pass_percentage" >= 0 AND "pass_percentage" <= 100),
  CONSTRAINT "grading_schemes_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "grading_schemes_school_id_idx" ON "grading_schemes"("school_id");
CREATE UNIQUE INDEX "grading_schemes_school_name_active_key"
  ON "grading_schemes"("school_id", LOWER("name"))
  WHERE "deleted_at" IS NULL;

ALTER TABLE "grading_schemes" OWNER TO progresseye_owner;
ALTER TABLE "grading_schemes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "grading_schemes" FORCE ROW LEVEL SECURITY;
CREATE POLICY "grading_schemes_tenant_isolation" ON "grading_schemes"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "grading_schemes" TO progresseye_app;

CREATE TABLE "grading_bands" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"      UUID NOT NULL,
  "scheme_id"      UUID NOT NULL,
  "label"          TEXT NOT NULL,
  "min_percentage" DECIMAL(5, 2) NOT NULL,
  "grade_point"    DECIMAL(4, 2) NOT NULL,
  "remark"         TEXT,
  "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "grading_bands_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "grading_bands_school_scheme_min_key" UNIQUE ("school_id", "scheme_id", "min_percentage"),
  CONSTRAINT "grading_bands_min_pct_chk" CHECK ("min_percentage" >= 0 AND "min_percentage" <= 100),
  CONSTRAINT "grading_bands_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "grading_bands_school_scheme_fkey" FOREIGN KEY ("school_id", "scheme_id") REFERENCES "grading_schemes"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "grading_bands_school_scheme_idx" ON "grading_bands"("school_id", "scheme_id");

ALTER TABLE "grading_bands" OWNER TO progresseye_owner;
ALTER TABLE "grading_bands" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "grading_bands" FORCE ROW LEVEL SECURITY;
CREATE POLICY "grading_bands_tenant_isolation" ON "grading_bands"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "grading_bands" TO progresseye_app;

-- Link terms to a fixed, snapshotted grading scheme
ALTER TABLE "terms"
  ADD COLUMN "grading_scheme_id" UUID,
  ADD COLUMN "scheme_snapshot_json" JSONB,
  ADD CONSTRAINT "terms_school_id_grading_scheme_fkey"
    FOREIGN KEY ("school_id", "grading_scheme_id") REFERENCES "grading_schemes"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. Exams & Per-Class Releases
CREATE TABLE "exams" (
  "id"                           UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"                    UUID NOT NULL,
  "academic_year_id"             UUID NOT NULL,
  "term_id"                      UUID NOT NULL,
  "grading_scheme_id"            UUID NOT NULL,
  "name"                         TEXT NOT NULL,
  "exam_type"                    TEXT NOT NULL,
  "weightage"                    DECIMAL(5, 2) NOT NULL DEFAULT 100,
  "schedule_released_at"         TIMESTAMP(3),
  "schedule_released_by_user_id" UUID,
  "created_at"                   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"                   TIMESTAMP(3) NOT NULL,
  "deleted_at"                   TIMESTAMP(3),

  CONSTRAINT "exams_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "exams_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "exams_type_chk" CHECK ("exam_type" IN ('unit_test', 'mid_term', 'final')),
  CONSTRAINT "exams_weightage_chk" CHECK ("weightage" > 0 AND "weightage" <= 100),
  CONSTRAINT "exams_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exams_school_year_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "exams_school_term_fkey" FOREIGN KEY ("school_id", "term_id") REFERENCES "terms"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "exams_school_scheme_fkey" FOREIGN KEY ("school_id", "grading_scheme_id") REFERENCES "grading_schemes"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exams_school_year_term_idx" ON "exams"("school_id", "academic_year_id", "term_id");
CREATE UNIQUE INDEX "exams_school_term_name_active_key"
  ON "exams"("school_id", "term_id", LOWER("name"))
  WHERE "deleted_at" IS NULL;

ALTER TABLE "exams" OWNER TO progresseye_owner;
ALTER TABLE "exams" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exams" FORCE ROW LEVEL SECURITY;
CREATE POLICY "exams_tenant_isolation" ON "exams"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "exams" TO progresseye_app;

CREATE TABLE "exam_class_releases" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "exam_id"              UUID NOT NULL,
  "class_id"             UUID NOT NULL,
  "status"               TEXT NOT NULL DEFAULT 'unpublished',
  "published_at"         TIMESTAMP(3),
  "published_by_user_id" UUID,
  "unpublished_at"       TIMESTAMP(3),
  "unpublished_reason"   TEXT,
  "scheme_snapshot_json" JSONB,
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,

  CONSTRAINT "exam_class_releases_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "exam_class_releases_school_exam_class_key" UNIQUE ("school_id", "exam_id", "class_id"),
  CONSTRAINT "exam_class_releases_status_chk" CHECK ("status" IN ('unpublished', 'published', 'revision_required')),
  CONSTRAINT "exam_class_releases_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_class_releases_school_exam_fkey" FOREIGN KEY ("school_id", "exam_id") REFERENCES "exams"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_class_releases_school_class_fkey" FOREIGN KEY ("school_id", "class_id") REFERENCES "classes"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exam_class_releases_school_exam_status_idx" ON "exam_class_releases"("school_id", "exam_id", "status");

ALTER TABLE "exam_class_releases" OWNER TO progresseye_owner;
ALTER TABLE "exam_class_releases" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exam_class_releases" FORCE ROW LEVEL SECURITY;
CREATE POLICY "exam_class_releases_tenant_isolation" ON "exam_class_releases"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "exam_class_releases" TO progresseye_app;

-- 3. Exam Subjects / Schedules
CREATE TABLE "exam_subjects" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"    UUID NOT NULL,
  "exam_id"      UUID NOT NULL,
  "section_id"   UUID NOT NULL,
  "subject_id"   UUID NOT NULL,
  "exam_date"    DATE NOT NULL,
  "start_minute" INTEGER NOT NULL,
  "end_minute"   INTEGER NOT NULL,
  "max_marks"    DECIMAL(6, 2) NOT NULL,
  "pass_marks"   DECIMAL(6, 2),
  "created_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"   TIMESTAMP(3) NOT NULL,
  "deleted_at"   TIMESTAMP(3),

  CONSTRAINT "exam_subjects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "exam_subjects_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "exam_subjects_time_chk" CHECK ("start_minute" >= 0 AND "end_minute" > "start_minute" AND "end_minute" <= 1440),
  CONSTRAINT "exam_subjects_marks_chk" CHECK ("max_marks" > 0 AND ("pass_marks" IS NULL OR ("pass_marks" >= 0 AND "pass_marks" <= "max_marks"))),
  CONSTRAINT "exam_subjects_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_subjects_school_exam_fkey" FOREIGN KEY ("school_id", "exam_id") REFERENCES "exams"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_subjects_school_section_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "exam_subjects_school_subject_fkey" FOREIGN KEY ("school_id", "subject_id") REFERENCES "subjects"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exam_subjects_school_exam_section_idx" ON "exam_subjects"("school_id", "exam_id", "section_id");
CREATE UNIQUE INDEX "exam_subjects_school_exam_section_subject_active_key"
  ON "exam_subjects"("school_id", "exam_id", "section_id", "subject_id")
  WHERE "deleted_at" IS NULL;

ALTER TABLE "exam_subjects" OWNER TO progresseye_owner;
ALTER TABLE "exam_subjects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exam_subjects" FORCE ROW LEVEL SECURITY;
CREATE POLICY "exam_subjects_tenant_isolation" ON "exam_subjects"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "exam_subjects" TO progresseye_app;

CREATE TABLE "exam_excluded_subjects" (
  "id"                  UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"           UUID NOT NULL,
  "exam_id"             UUID NOT NULL,
  "section_id"          UUID NOT NULL,
  "subject_id"          UUID NOT NULL,
  "reason"              TEXT NOT NULL,
  "excluded_by_user_id" UUID NOT NULL,
  "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "exam_excluded_subjects_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "exam_excluded_subjects_school_exam_sec_sub_key" UNIQUE ("school_id", "exam_id", "section_id", "subject_id"),
  CONSTRAINT "exam_excluded_subjects_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_excluded_subjects_school_exam_fkey" FOREIGN KEY ("school_id", "exam_id") REFERENCES "exams"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_excluded_subjects_school_section_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "exam_excluded_subjects_school_subject_fkey" FOREIGN KEY ("school_id", "subject_id") REFERENCES "subjects"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exam_excluded_subjects_school_exam_section_idx" ON "exam_excluded_subjects"("school_id", "exam_id", "section_id");

ALTER TABLE "exam_excluded_subjects" OWNER TO progresseye_owner;
ALTER TABLE "exam_excluded_subjects" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exam_excluded_subjects" FORCE ROW LEVEL SECURITY;
CREATE POLICY "exam_excluded_subjects_tenant_isolation" ON "exam_excluded_subjects"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "exam_excluded_subjects" TO progresseye_app;

-- 4. Exam Marks, Moderations & Disputes
CREATE TABLE "exam_marks" (
  "id"                 UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"          UUID NOT NULL,
  "exam_subject_id"    UUID NOT NULL,
  "student_id"         UUID NOT NULL,
  "marks_obtained"     DECIMAL(6, 2),
  "status"             TEXT NOT NULL DEFAULT 'present',
  "version"            INTEGER NOT NULL DEFAULT 1,
  "is_locked"          BOOLEAN NOT NULL DEFAULT false,
  "locked_at"          TIMESTAMP(3),
  "locked_by_user_id"  UUID,
  "entered_by_user_id" UUID,
  "created_at"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"         TIMESTAMP(3) NOT NULL,

  CONSTRAINT "exam_marks_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "exam_marks_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "exam_marks_school_subject_student_key" UNIQUE ("school_id", "exam_subject_id", "student_id"),
  CONSTRAINT "exam_marks_status_chk" CHECK ("status" IN ('present', 'absent', 'exempt')),
  CONSTRAINT "exam_marks_present_val_chk" CHECK (("status" = 'present' AND "marks_obtained" IS NOT NULL AND "marks_obtained" >= 0) OR ("status" IN ('absent', 'exempt') AND "marks_obtained" IS NULL)),
  CONSTRAINT "exam_marks_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_marks_school_subject_fkey" FOREIGN KEY ("school_id", "exam_subject_id") REFERENCES "exam_subjects"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_marks_school_student_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exam_marks_school_subject_idx" ON "exam_marks"("school_id", "exam_subject_id");

ALTER TABLE "exam_marks" OWNER TO progresseye_owner;
ALTER TABLE "exam_marks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exam_marks" FORCE ROW LEVEL SECURITY;
CREATE POLICY "exam_marks_tenant_isolation" ON "exam_marks"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "exam_marks" TO progresseye_app;

CREATE TABLE "mark_moderations" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "exam_mark_id"         UUID NOT NULL,
  "base_version"         INTEGER NOT NULL DEFAULT 1,
  "proposed_marks"       DECIMAL(6, 2),
  "proposed_status"      TEXT NOT NULL,
  "reason"               TEXT NOT NULL,
  "status"               TEXT NOT NULL DEFAULT 'pending',
  "requested_by_user_id" UUID NOT NULL,
  "reviewed_by_user_id"  UUID,
  "reviewed_at"          TIMESTAMP(3),
  "review_note"          TEXT,
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,

  CONSTRAINT "mark_moderations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mark_moderations_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "mark_moderations_proposed_status_chk" CHECK ("proposed_status" IN ('present', 'absent', 'exempt')),
  CONSTRAINT "mark_moderations_status_chk" CHECK ("status" IN ('pending', 'approved', 'rejected')),
  CONSTRAINT "mark_moderations_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "mark_moderations_school_mark_fkey" FOREIGN KEY ("school_id", "exam_mark_id") REFERENCES "exam_marks"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "mark_moderations_school_status_idx" ON "mark_moderations"("school_id", "status");

ALTER TABLE "mark_moderations" OWNER TO progresseye_owner;
ALTER TABLE "mark_moderations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "mark_moderations" FORCE ROW LEVEL SECURITY;
CREATE POLICY "mark_moderations_tenant_isolation" ON "mark_moderations"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "mark_moderations" TO progresseye_app;

CREATE TABLE "mark_disputes" (
  "id"                  UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"           UUID NOT NULL,
  "exam_mark_id"        UUID NOT NULL,
  "raised_by_user_id"   UUID NOT NULL,
  "reason"              TEXT NOT NULL,
  "status"              TEXT NOT NULL DEFAULT 'open',
  "resolution_note"     TEXT,
  "resolved_by_user_id" UUID,
  "resolved_at"         TIMESTAMP(3),
  "moderation_id"       UUID,
  "created_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"          TIMESTAMP(3) NOT NULL,

  CONSTRAINT "mark_disputes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "mark_disputes_status_chk" CHECK ("status" IN ('open', 'resolved', 'rejected')),
  CONSTRAINT "mark_disputes_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "mark_disputes_school_mark_fkey" FOREIGN KEY ("school_id", "exam_mark_id") REFERENCES "exam_marks"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "mark_disputes_school_moderation_fkey" FOREIGN KEY ("school_id", "moderation_id") REFERENCES "mark_moderations"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "mark_disputes_school_status_idx" ON "mark_disputes"("school_id", "status");

ALTER TABLE "mark_disputes" OWNER TO progresseye_owner;
ALTER TABLE "mark_disputes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "mark_disputes" FORCE ROW LEVEL SECURITY;
CREATE POLICY "mark_disputes_tenant_isolation" ON "mark_disputes"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "mark_disputes" TO progresseye_app;

-- 5. Computed & Snapshotted Exam Student Results
CREATE TABLE "exam_student_results" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "exam_id"              UUID NOT NULL,
  "class_id"             UUID NOT NULL,
  "section_id"           UUID NOT NULL,
  "student_id"           UUID NOT NULL,
  "total_obtained"       DECIMAL(8, 2) NOT NULL,
  "total_max"            DECIMAL(8, 2) NOT NULL,
  "percentage"           DECIMAL(5, 2),
  "grade"                TEXT,
  "grade_point"          DECIMAL(4, 2),
  "passed"               BOOLEAN NOT NULL,
  "section_rank"         INTEGER,
  "class_rank"           INTEGER,
  "scheme_snapshot_json" JSONB NOT NULL,
  "computed_at"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "exam_student_results_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "exam_student_results_school_exam_student_key" UNIQUE ("school_id", "exam_id", "student_id"),
  CONSTRAINT "exam_student_results_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_student_results_school_exam_fkey" FOREIGN KEY ("school_id", "exam_id") REFERENCES "exams"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "exam_student_results_school_class_fkey" FOREIGN KEY ("school_id", "class_id") REFERENCES "classes"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "exam_student_results_school_section_fkey" FOREIGN KEY ("school_id", "section_id") REFERENCES "sections"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "exam_student_results_school_student_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exam_student_results_school_exam_class_idx" ON "exam_student_results"("school_id", "exam_id", "class_id");
CREATE INDEX "exam_student_results_school_exam_section_idx" ON "exam_student_results"("school_id", "exam_id", "section_id");

ALTER TABLE "exam_student_results" OWNER TO progresseye_owner;
ALTER TABLE "exam_student_results" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "exam_student_results" FORCE ROW LEVEL SECURITY;
CREATE POLICY "exam_student_results_tenant_isolation" ON "exam_student_results"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "exam_student_results" TO progresseye_app;
