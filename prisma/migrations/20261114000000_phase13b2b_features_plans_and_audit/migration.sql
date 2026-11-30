-- ---------------------------------------------------------
-- Phase 13b-2b: Feature Flags, Subscription Plans & Audit Retention
-- Retention Policy Note (audit_logs, platform_audit_logs): TODO-REAL-DATA (pending legal review)
-- ---------------------------------------------------------

-- 1. Global Subscription Plans Catalog (read-only to progresseye_app and progresseye_ro)
CREATE TABLE "subscription_plans" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "default_features" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "subscription_plans_slug_key" ON "subscription_plans"("slug");

ALTER TABLE "subscription_plans" OWNER TO progresseye_owner;
GRANT SELECT ON "subscription_plans" TO progresseye_app, progresseye_ro, progresseye_owner;

-- Seed canonical subscription plans idempotently
INSERT INTO "subscription_plans" ("id", "slug", "name", "description", "default_features", "is_active", "created_at", "updated_at")
VALUES
    (
        gen_random_uuid(),
        'starter',
        'Starter Plan',
        'Core academic and attendance foundation',
        '[]'::jsonb,
        true,
        CURRENT_TIMESTAMP(3),
        CURRENT_TIMESTAMP(3)
    ),
    (
        gen_random_uuid(),
        'growth',
        'Growth Plan',
        'Includes online payments and transport GPS tracking',
        '["online_payments", "transport_gps"]'::jsonb,
        true,
        CURRENT_TIMESTAMP(3),
        CURRENT_TIMESTAMP(3)
    ),
    (
        gen_random_uuid(),
        'enterprise',
        'Enterprise Plan',
        'Full institutional suite with all optional modules enabled',
        '["biometric_attendance", "online_payments", "transport_gps", "hostel_management", "counseling_notes"]'::jsonb,
        true,
        CURRENT_TIMESTAMP(3),
        CURRENT_TIMESTAMP(3)
    )
ON CONFLICT ("slug") DO NOTHING;

-- 2. Link schools to subscription_plans (nullable for existing rows)
ALTER TABLE "schools"
    ADD COLUMN "subscription_plan_id" UUID;

ALTER TABLE "schools"
    ADD CONSTRAINT "schools_subscription_plan_id_fkey"
    FOREIGN KEY ("subscription_plan_id") REFERENCES "subscription_plans"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

-- 3. Tenant-Scoped Feature Flags Table (school_features)
CREATE TABLE "school_features" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "feature_key" TEXT NOT NULL,
    "is_enabled" BOOLEAN NOT NULL DEFAULT false,
    "config" JSONB,
    "updated_by_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT "school_features_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_school_features_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "school_features_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX "school_features_school_id_feature_key_key" ON "school_features"("school_id", "feature_key");
CREATE INDEX "school_features_school_id_idx" ON "school_features"("school_id");

-- 4. Row Level Security: Phase 11 Pattern Exactly
ALTER TABLE "school_features" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "school_features" FORCE ROW LEVEL SECURITY;

CREATE POLICY "school_features_tenant_isolation" ON "school_features"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);

ALTER TABLE "school_features" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "school_features" TO progresseye_app;
GRANT SELECT ON "school_features" TO progresseye_ro, progresseye_owner;
