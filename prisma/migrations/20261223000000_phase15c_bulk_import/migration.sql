-- Phase 15c: Bulk Import (import_jobs + students.import_hmac + RLS)

ALTER TABLE "students" ADD COLUMN "import_hmac" TEXT;
CREATE INDEX "students_school_import_hmac_idx"
  ON "students"("school_id", "import_hmac")
  WHERE "deleted_at" IS NULL AND "import_hmac" IS NOT NULL;

CREATE TABLE "import_jobs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "entity_type" TEXT NOT NULL,
    "academic_year_id" UUID,
    "format" TEXT NOT NULL,
    "date_format" TEXT NOT NULL DEFAULT 'DD/MM/YYYY',
    "object_key" TEXT NOT NULL,
    "file_hash" TEXT NOT NULL,
    "file_size_bytes" INTEGER NOT NULL,
    "column_mapping" JSONB,
    "status" TEXT NOT NULL DEFAULT 'pending_dry_run',
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "processed_rows" INTEGER NOT NULL DEFAULT 0,
    "valid_rows" INTEGER NOT NULL DEFAULT 0,
    "created_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "error_count" INTEGER NOT NULL DEFAULT 0,
    "matched_guardians" JSONB NOT NULL DEFAULT '[]',
    "preview_rows" JSONB NOT NULL DEFAULT '[]',
    "error_summary" JSONB NOT NULL DEFAULT '[]',
    "error_report_key" TEXT,
    "error_message" TEXT,
    "source_deleted_at" TIMESTAMP(3),
    "report_expires_at" TIMESTAMP(3),
    "report_deleted_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT "import_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_import_jobs_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "chk_import_jobs_entity_type" CHECK (entity_type IN ('students', 'staff', 'subjects')),
    CONSTRAINT "chk_import_jobs_format" CHECK (format IN ('csv', 'xlsx')),
    CONSTRAINT "chk_import_jobs_date_format" CHECK (date_format IN ('DD/MM/YYYY', 'YYYY-MM-DD', 'AUTO')),
    CONSTRAINT "chk_import_jobs_status" CHECK (status IN (
        'pending_dry_run',
        'validating',
        'dry_run_ready',
        'dry_run_failed',
        'committing',
        'completed',
        'completed_with_errors',
        'failed'
    )),
    CONSTRAINT "import_jobs_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "import_jobs_school_id_created_by_fkey" FOREIGN KEY ("school_id", "created_by_user_id") REFERENCES "users"("school_id", "id") ON DELETE RESTRICT,
    CONSTRAINT "import_jobs_school_id_academic_year_fkey" FOREIGN KEY ("school_id", "academic_year_id") REFERENCES "academic_years"("school_id", "id") ON DELETE RESTRICT
);

-- Enforce one active import per school and entity at DB level
CREATE UNIQUE INDEX "import_jobs_one_active_per_school_entity_idx"
  ON "import_jobs"("school_id", "entity_type")
  WHERE "status" IN ('pending_dry_run', 'validating', 'committing');

CREATE INDEX "import_jobs_school_created_idx" ON "import_jobs"("school_id", "created_at");
CREATE INDEX "import_jobs_status_updated_idx" ON "import_jobs"("status", "updated_at");

-- Row-Level Security & Privileges for progresseye_app
ALTER TABLE "import_jobs" OWNER TO progresseye_owner;
ALTER TABLE "import_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "import_jobs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "import_jobs_tenant_isolation" ON "import_jobs";
CREATE POLICY "import_jobs_tenant_isolation" ON "import_jobs"
  FOR ALL TO progresseye_app
  USING (school_id = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK (school_id = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "import_jobs" TO progresseye_app;
