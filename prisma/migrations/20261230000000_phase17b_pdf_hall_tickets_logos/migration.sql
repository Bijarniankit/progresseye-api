-- Phase 17b: School Logo, Report Card PDF Jobs & Artifacts

ALTER TABLE "schools"
  ADD COLUMN "logo_object_key" TEXT;

ALTER TABLE "exam_class_releases"
  ADD COLUMN "publish_version" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "report_card_jobs" (
  "id"                   UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"            UUID NOT NULL,
  "exam_id"              UUID NOT NULL,
  "class_id"             UUID NOT NULL,
  "publish_version"      INTEGER NOT NULL DEFAULT 1,
  "status"               TEXT NOT NULL DEFAULT 'queued',
  "total_count"          INTEGER NOT NULL DEFAULT 0,
  "generated_count"      INTEGER NOT NULL DEFAULT 0,
  "error_message"        TEXT,
  "requested_by_user_id" UUID NOT NULL,
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,

  CONSTRAINT "report_card_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "report_card_jobs_school_id_id_key" UNIQUE ("school_id", "id"),
  CONSTRAINT "report_card_jobs_status_chk" CHECK ("status" IN ('queued', 'processing', 'completed', 'failed')),
  CONSTRAINT "report_card_jobs_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "report_card_jobs_school_exam_fkey" FOREIGN KEY ("school_id", "exam_id") REFERENCES "exams"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "report_card_jobs_school_class_fkey" FOREIGN KEY ("school_id", "class_id") REFERENCES "classes"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "report_card_jobs_school_exam_class_idx" ON "report_card_jobs"("school_id", "exam_id", "class_id");

ALTER TABLE "report_card_jobs" OWNER TO progresseye_owner;
ALTER TABLE "report_card_jobs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "report_card_jobs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "report_card_jobs_tenant_isolation" ON "report_card_jobs"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "report_card_jobs" TO progresseye_app;

CREATE TABLE "report_card_pdfs" (
  "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
  "school_id"      UUID NOT NULL,
  "exam_id"        UUID NOT NULL,
  "class_id"       UUID NOT NULL,
  "student_id"     UUID NOT NULL,
  "object_key"     TEXT NOT NULL,
  "is_active"      BOOLEAN NOT NULL DEFAULT true,
  "generated_at"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "invalidated_at" TIMESTAMP(3),

  CONSTRAINT "report_card_pdfs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "report_card_pdfs_school_exam_student_key" UNIQUE ("school_id", "exam_id", "student_id"),
  CONSTRAINT "report_card_pdfs_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "report_card_pdfs_school_exam_fkey" FOREIGN KEY ("school_id", "exam_id") REFERENCES "exams"("school_id", "id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "report_card_pdfs_school_class_fkey" FOREIGN KEY ("school_id", "class_id") REFERENCES "classes"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "report_card_pdfs_school_student_fkey" FOREIGN KEY ("school_id", "student_id") REFERENCES "students"("school_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "report_card_pdfs_school_exam_class_active_idx" ON "report_card_pdfs"("school_id", "exam_id", "class_id", "is_active");

ALTER TABLE "report_card_pdfs" OWNER TO progresseye_owner;
ALTER TABLE "report_card_pdfs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "report_card_pdfs" FORCE ROW LEVEL SECURITY;
CREATE POLICY "report_card_pdfs_tenant_isolation" ON "report_card_pdfs"
  USING ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid)
  WITH CHECK ("school_id" = NULLIF(current_setting('app.current_school_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "report_card_pdfs" TO progresseye_app;
