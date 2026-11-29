-- ---------------------------------------------------------
-- Phase 13b-2: Matrix Updates and School Invites Foundation
-- ---------------------------------------------------------

-- 1. Create school_invites table (Tenant Scoped Onboarding Tokens)
CREATE TABLE "school_invites" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "school_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "email" CITEXT NOT NULL,
    "first_name" TEXT,
    "last_name" TEXT,
    "token_hash" TEXT NOT NULL,
    "invited_by_user_id" UUID NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    CONSTRAINT "school_invites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_school_invites_school_not_nil" CHECK (school_id <> '00000000-0000-0000-0000-000000000000'::uuid),
    CONSTRAINT "school_invites_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE,
    CONSTRAINT "school_invites_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE
);

-- Unique index on token_hash for lookup and single-use guarantee
CREATE UNIQUE INDEX "school_invites_token_hash_key" ON "school_invites"("token_hash");

-- Tenant isolation and lookups indices
CREATE INDEX "school_invites_school_id_idx" ON "school_invites"("school_id");
CREATE INDEX "school_invites_school_id_email_idx" ON "school_invites"("school_id", "email");

-- 2. Row Level Security: Phase 11 Pattern Exactly
ALTER TABLE "school_invites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "school_invites" FORCE ROW LEVEL SECURITY;

CREATE POLICY "school_invites_tenant_isolation" ON "school_invites"
    FOR ALL
    USING (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid)
    WITH CHECK (school_id = COALESCE(NULLIF(current_setting('app.current_school_id', true), ''), '00000000-0000-0000-0000-000000000000')::uuid);

ALTER TABLE "school_invites" OWNER TO progresseye_owner;
GRANT SELECT, INSERT, UPDATE ON "school_invites" TO progresseye_app;
GRANT SELECT ON "school_invites" TO progresseye_ro, progresseye_owner;

-- 3. Canonical Permission Catalog update: add finance.payment.pay
INSERT INTO "permissions" ("id", "code", "module", "description", "created_at")
VALUES (
    gen_random_uuid(),
    'finance.payment.pay',
    'finance',
    'Pay own fee invoices (parent self-service)',
    CURRENT_TIMESTAMP(3)
)
ON CONFLICT ("code") DO NOTHING;

-- 4. Role Permission Data Migration: update built-in roles across all schools under tenant context
DO $$
DECLARE
    v_school_ids UUID[];
    v_school_id UUID;
    v_parent_role_id UUID;
    v_pay_perm_id UUID;
    v_record_perm_id UUID;
    v_student_read_perm_id UUID;
BEGIN
    SELECT id INTO v_pay_perm_id FROM permissions WHERE code = 'finance.payment.pay';
    SELECT id INTO v_record_perm_id FROM permissions WHERE code = 'finance.payment.record';
    SELECT id INTO v_student_read_perm_id FROM permissions WHERE code = 'people.student.read';

    PERFORM set_config('app.current_school_id', '', true);

    SELECT ARRAY(
        SELECT s.id
        FROM schools s
        WHERE s.id <> '00000000-0000-0000-0000-000000000001'::uuid
    ) INTO v_school_ids;

    FOREACH v_school_id IN ARRAY v_school_ids LOOP
        PERFORM set_config('app.current_school_id', v_school_id::text, true);

        -- 4a. Update Parent role: remove finance.payment.record, add finance.payment.pay
        SELECT id INTO v_parent_role_id FROM roles WHERE school_id = v_school_id AND slug = 'parent';
        IF v_parent_role_id IS NOT NULL THEN
            IF v_record_perm_id IS NOT NULL THEN
                DELETE FROM role_permissions
                WHERE school_id = v_school_id AND role_id = v_parent_role_id AND permission_id = v_record_perm_id;
            END IF;

            IF v_pay_perm_id IS NOT NULL THEN
                INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
                VALUES (gen_random_uuid(), v_school_id, v_parent_role_id, v_pay_perm_id, CURRENT_TIMESTAMP(3))
                ON CONFLICT ("school_id", "role_id", "permission_id") DO NOTHING;
            END IF;
        END IF;

        -- 4b. Trim people.student.read from librarian, transport_manager, hostel_warden, nurse, counselor
        IF v_student_read_perm_id IS NOT NULL THEN
            DELETE FROM role_permissions
            WHERE school_id = v_school_id
              AND permission_id = v_student_read_perm_id
              AND role_id IN (
                  SELECT id FROM roles
                  WHERE school_id = v_school_id
                    AND slug IN ('librarian', 'transport_manager', 'hostel_warden', 'nurse', 'counselor')
              );
        END IF;
    END LOOP;

    PERFORM set_config('app.current_school_id', '', true);
END $$;
