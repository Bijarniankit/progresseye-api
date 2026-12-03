import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

async function main() {
  const dbUrlBase =
    process.env.DATABASE_URL?.substring(0, process.env.DATABASE_URL.lastIndexOf("/")) ??
    "postgresql://postgres@localhost:5432";

  console.log("=== 1. Testing Migration Deploy from Empty Database ===");
  const adminPrisma = new PrismaClient({
    datasources: { db: { url: `${dbUrlBase}/postgres` } },
  });
  await adminPrisma.$connect();

  await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS test_ci_empty;`);
  await adminPrisma.$executeRawUnsafe(`CREATE DATABASE test_ci_empty;`);
  console.log("Created test_ci_empty database.");

  const emptyDeployOutput = execSync("pnpm prisma migrate deploy", {
    env: {
      ...process.env,
      DATABASE_URL: `${dbUrlBase}/test_ci_empty`,
      DIRECT_URL: `${dbUrlBase}/test_ci_empty`,
    },
    encoding: "utf8",
  });
  console.log(emptyDeployOutput);

  const emptyPrisma = new PrismaClient({
    datasources: { db: { url: `${dbUrlBase}/test_ci_empty` } },
  });
  await emptyPrisma.$connect();

  const emptyTables: any[] = await emptyPrisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;
  `;
  console.log(`Verified ${emptyTables.length} tables deployed in empty database.`);

  // Run the real bootstrap path on the fresh empty database and verify platform_admin grants
  execSync("pnpm exec ts-node scripts/bootstrap-platform-admin.ts", {
    env: {
      ...process.env,
      DATABASE_URL: `${dbUrlBase}/test_ci_empty`,
      DIRECT_URL: `${dbUrlBase}/test_ci_empty`,
      NODE_ENV: "development",
      ENABLE_PLATFORM_BOOTSTRAP: "true",
      PLATFORM_BOOTSTRAP_SECRET: "ci_verify_migrations_bootstrap_secret_32chars",
      PLATFORM_ADMIN_EMAIL: "verify-bootstrap@progresseye.internal",
    },
    encoding: "utf8",
  });

  const platformAdminGrants: Array<{ role_slug: string; permission_code: string }> =
    await emptyPrisma.$queryRaw`
      SELECT r.slug AS role_slug, p.code AS permission_code
      FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id
      WHERE rp.school_id = '00000000-0000-0000-0000-000000000001'::uuid
        AND r.slug = 'platform_admin'
      ORDER BY p.code ASC;
    `;
  console.log(
    "Verified fresh-DB + bootstrap platform_admin role_permissions:",
    JSON.stringify(platformAdminGrants),
  );
  if (!platformAdminGrants.some((g) => g.permission_code === "platform.school.read")) {
    throw new Error(
      "Fresh migrations + bootstrap failed to grant platform.school.read to platform_admin!",
    );
  }
  await emptyPrisma.$disconnect();

  console.log("\n=== 2. Testing Migration Deploy from Main Schema Upgrade ===");
  await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS test_ci_upgrade;`);
  await adminPrisma.$executeRawUnsafe(`CREATE DATABASE test_ci_upgrade;`);
  console.log("Created test_ci_upgrade database.");

  const upgradeDbUrl = `${dbUrlBase}/test_ci_upgrade`;
  const upgradePrisma = new PrismaClient({
    datasources: { db: { url: upgradeDbUrl } },
  });
  await upgradePrisma.$connect();

  // Create _prisma_migrations table
  await upgradePrisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
      "id" VARCHAR(36) PRIMARY KEY,
      "checksum" VARCHAR(64) NOT NULL,
      "finished_at" TIMESTAMPTZ,
      "migration_name" VARCHAR(255) NOT NULL,
      "logs" TEXT,
      "rolled_back_at" TIMESTAMPTZ,
      "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "applied_steps_count" INTEGER NOT NULL DEFAULT 0
    );
  `);

  const baselineMigrations = [
    "20261012000000_enable_postgresql_extensions",
    "20261024000000_create_public_leads",
    "20261024010000_add_notified_at_to_leads",
    "20261102000000_tenancy_and_row_level_security",
    "20261108000000_auth_and_session_foundation",
    "20261109000000_account_lifecycle_and_reset_tokens",
    "20261110000000_two_factor_auth_and_recovery_codes",
    "20261111000000_platform_provisioning_and_system_tenant",
    "20261113000000_phase13b2_matrix_and_school_invites",
  ];

  const migrationsDir = path.resolve(__dirname, "../../prisma/migrations");

  for (const mig of baselineMigrations) {
    const migFile = path.join(migrationsDir, mig, "migration.sql");
    execSync(`pnpm prisma db execute --file "${migFile}" --url "${upgradeDbUrl}"`, {
      encoding: "utf8",
    });

    const checksum = crypto.createHash("sha256").update(fs.readFileSync(migFile)).digest("hex");
    const migId = crypto.randomUUID();
    await upgradePrisma.$executeRawUnsafe(`
      INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count")
      VALUES ('${migId}', '${checksum}', now(), '${mig}', 1);
    `);
  }

  // Seed sample tenant data across two schools with pre-13b-2 permissions
  const sampleSchoolId = "018f0000-0000-7000-8000-000000000001";
  const secondSchoolId = "018f0000-0000-7000-8000-000000000011";
  const sampleUserId = "018f0000-0000-7000-8000-000000000002";
  const sampleSessionId = "018f0000-0000-7000-8000-000000000003";
  const sampleFamilyId = "018f0000-0000-7000-8000-000000000004";
  const sampleResetTokenId = "018f0000-0000-7000-8000-000000000005";
  const sampleVerifyTokenId = "018f0000-0000-7000-8000-000000000006";

  await upgradePrisma.$executeRawUnsafe(`
    INSERT INTO schools (id, slug, name, updated_at)
    VALUES
      ('${sampleSchoolId}'::uuid, 'main-school', 'Main School', CURRENT_TIMESTAMP),
      ('${secondSchoolId}'::uuid, 'second-school', 'Second School', CURRENT_TIMESTAMP);
  `);

  await upgradePrisma.$executeRawUnsafe(`
    INSERT INTO users (id, school_id, email, first_name, last_name, password_hash, email_verified_at, updated_at)
    VALUES ('${sampleUserId}'::uuid, '${sampleSchoolId}'::uuid, 'main-user@example.com', 'Main', 'User', 'seeded_hash', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  `);

  await upgradePrisma.$executeRawUnsafe(`
    INSERT INTO sessions (id, school_id, user_id, token_hash, family_id, expires_at, created_at, updated_at)
    VALUES ('${sampleSessionId}'::uuid, '${sampleSchoolId}'::uuid, '${sampleUserId}'::uuid, 'seeded_refresh_hash', '${sampleFamilyId}'::uuid, CURRENT_TIMESTAMP + INTERVAL '7 days', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  `);

  await upgradePrisma.$executeRawUnsafe(`
    INSERT INTO password_reset_tokens (id, school_id, user_id, token_hash, expires_at, created_at)
    VALUES ('${sampleResetTokenId}'::uuid, '${sampleSchoolId}'::uuid, '${sampleUserId}'::uuid, 'seeded_reset_hash', CURRENT_TIMESTAMP + INTERVAL '1 hour', CURRENT_TIMESTAMP);
  `);

  await upgradePrisma.$executeRawUnsafe(`
    INSERT INTO email_verification_tokens (id, school_id, user_id, token_hash, expires_at, created_at)
    VALUES ('${sampleVerifyTokenId}'::uuid, '${sampleSchoolId}'::uuid, '${sampleUserId}'::uuid, 'seeded_verify_hash', CURRENT_TIMESTAMP + INTERVAL '24 hours', CURRENT_TIMESTAMP);
  `);

  // Seed pre-13b-2 permissions and attach old parent/trimmed-role permissions to both schools
  await upgradePrisma.$executeRawUnsafe(`
    INSERT INTO permissions (id, code, module, description, created_at)
    VALUES
      (gen_random_uuid(), 'finance.payment.record', 'finance', 'Record fee payments', CURRENT_TIMESTAMP),
      (gen_random_uuid(), 'people.student.read', 'people', 'View student directory', CURRENT_TIMESTAMP)
    ON CONFLICT (code) DO NOTHING;
  `);

  const trimmedSlugs = ["librarian", "transport_manager", "hostel_warden", "nurse", "counselor"];
  for (const sId of [sampleSchoolId, secondSchoolId]) {
    await upgradePrisma.$executeRawUnsafe(`
      INSERT INTO roles (id, school_id, name, slug, description, is_system, created_at, updated_at)
      VALUES (gen_random_uuid(), '${sId}'::uuid, 'Parent', 'parent', 'Parent role', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    `);
    await upgradePrisma.$executeRawUnsafe(`
      INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
      VALUES (
        gen_random_uuid(),
        '${sId}'::uuid,
        (SELECT id FROM roles WHERE school_id = '${sId}'::uuid AND slug = 'parent'),
        (SELECT id FROM permissions WHERE code = 'finance.payment.record'),
        CURRENT_TIMESTAMP
      );
    `);

    for (const slug of trimmedSlugs) {
      await upgradePrisma.$executeRawUnsafe(`
        INSERT INTO roles (id, school_id, name, slug, description, is_system, created_at, updated_at)
        VALUES (gen_random_uuid(), '${sId}'::uuid, '${slug}', '${slug}', '${slug} role', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `);
      await upgradePrisma.$executeRawUnsafe(`
        INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
        VALUES (
          gen_random_uuid(),
          '${sId}'::uuid,
          (SELECT id FROM roles WHERE school_id = '${sId}'::uuid AND slug = '${slug}'),
          (SELECT id FROM permissions WHERE code = 'people.student.read'),
          CURRENT_TIMESTAMP
        );
      `);
    }
  }

  console.log(
    "Real main schema (migrations 1-9) applied and 2 schools (main-school, second-school) seeded prior to 20261114000000.",
  );

  // Configure progresseye_owner credentials & ownership for deploying 20261113000000 as progresseye_owner
  const ownerSecret = process.env.OWNER_ROLE_SECRET || "ci_owner_verify_secret";
  await upgradePrisma.$executeRawUnsafe(
    `ALTER ROLE progresseye_owner WITH PASSWORD '${ownerSecret.replace(/'/g, "''")}';`,
  );
  await upgradePrisma.$executeRawUnsafe(
    `ALTER TABLE "_prisma_migrations" OWNER TO progresseye_owner;`,
  );
  await upgradePrisma.$executeRawUnsafe(`GRANT ALL ON SCHEMA public TO progresseye_owner;`);
  await upgradePrisma.$executeRawUnsafe(
    `GRANT ALL ON ALL TABLES IN SCHEMA public TO progresseye_owner;`,
  );

  const urlObj = new URL(upgradeDbUrl);
  const ownerUpgradeDbUrl = `postgresql://progresseye_owner:${encodeURIComponent(ownerSecret)}@${urlObj.hostname}:${urlObj.port || "5432"}/test_ci_upgrade`;

  console.log("Running prisma migrate deploy as progresseye_owner on upgraded database...");
  const upgradeDeployOutput = execSync("pnpm prisma migrate deploy", {
    env: {
      ...process.env,
      DATABASE_URL: ownerUpgradeDbUrl,
      DIRECT_URL: ownerUpgradeDbUrl,
    },
    encoding: "utf8",
  });
  console.log(upgradeDeployOutput);

  const existingSchool: any[] = await upgradePrisma.$queryRaw`
    SELECT id, slug, name FROM schools WHERE slug = 'main-school';
  `;
  if (existingSchool.length !== 1) {
    throw new Error("Existing school not preserved after migration deploy!");
  }
  console.log("Verified pre-existing school preserved after upgrade.");

  const existingUser: any[] = await upgradePrisma.$queryRaw`
    SELECT id, email, is_two_factor_enabled FROM users WHERE id = ${sampleUserId}::uuid;
  `;
  if (existingUser.length !== 1 || existingUser[0].is_two_factor_enabled !== false) {
    throw new Error("Existing user not preserved or is_two_factor_enabled default failed!");
  }
  console.log("Verified pre-existing user preserved and is_two_factor_enabled defaulted to false.");

  const existingSession: any[] = await upgradePrisma.$queryRaw`
    SELECT id, token_hash FROM sessions WHERE id = ${sampleSessionId}::uuid;
  `;
  if (existingSession.length !== 1) {
    throw new Error("Existing session not preserved after migration deploy!");
  }
  console.log("Verified pre-existing session preserved after upgrade.");

  const existingResetToken: any[] = await upgradePrisma.$queryRaw`
    SELECT id, token_hash FROM password_reset_tokens WHERE id = ${sampleResetTokenId}::uuid;
  `;
  if (existingResetToken.length !== 1) {
    throw new Error("Existing password reset token not preserved after migration deploy!");
  }
  console.log("Verified pre-existing password reset token preserved after upgrade.");

  const existingVerifyToken: any[] = await upgradePrisma.$queryRaw`
    SELECT id, token_hash FROM email_verification_tokens WHERE id = ${sampleVerifyTokenId}::uuid;
  `;
  if (existingVerifyToken.length !== 1) {
    throw new Error("Existing email verification token not preserved after migration deploy!");
  }
  console.log("Verified pre-existing email verification token preserved after upgrade.");

  const totpSecretTable: any[] = await upgradePrisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'user_two_factor_secrets';
  `;
  if (totpSecretTable.length !== 1) {
    throw new Error("Phase 12b-2 user_two_factor_secrets table not found!");
  }

  const recoveryCodeTable: any[] = await upgradePrisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'user_recovery_codes';
  `;
  if (recoveryCodeTable.length !== 1) {
    throw new Error("Phase 12b-2 user_recovery_codes table not found!");
  }
  console.log("Verified Phase 12b-2 TOTP and recovery codes tables deployed successfully.");

  const schoolInvitesTable: any[] = await upgradePrisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'school_invites';
  `;
  if (schoolInvitesTable.length !== 1) {
    throw new Error("Phase 13b-2a school_invites table not found!");
  }
  console.log("Verified Phase 13b-2a school_invites table preserved cleanly.");

  const seededPlans: Array<{ slug: string }> = await upgradePrisma.$queryRaw`
    SELECT slug FROM subscription_plans ORDER BY slug ASC;
  `;
  const planSlugs = seededPlans.map((p) => p.slug);
  if (
    planSlugs.length !== 3 ||
    !planSlugs.includes("starter") ||
    !planSlugs.includes("growth") ||
    !planSlugs.includes("enterprise")
  ) {
    throw new Error(
      `Phase 13b-2b subscription_plans catalog mismatch: got [${planSlugs.join(", ")}]`,
    );
  }

  const preExistingSchools: Array<{ slug: string; subscription_plan_id: string | null }> =
    await upgradePrisma.$queryRaw`
      SELECT slug, subscription_plan_id FROM schools WHERE slug IN ('main-school', 'second-school');
    `;
  if (preExistingSchools.length !== 2) {
    throw new Error(
      "Expected 2 pre-existing seeded schools (main-school, second-school) after upgrade!",
    );
  }
  if (preExistingSchools.some((s) => s.subscription_plan_id !== null)) {
    throw new Error("Existing schools must have subscription_plan_id = NULL after upgrade!");
  }

  const schoolFeaturesTable: any[] = await upgradePrisma.$queryRaw`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'school_features';
  `;
  if (schoolFeaturesTable.length !== 1) {
    throw new Error("Phase 13b-2b school_features table not found!");
  }

  const existingSchoolFeatureRows: Array<{ count: bigint }> = await upgradePrisma.$queryRaw`
    SELECT COUNT(*)::bigint AS count
    FROM school_features sf
    JOIN schools s ON s.id = sf.school_id
    WHERE s.slug IN ('main-school', 'second-school');
  `;
  if (Number(existingSchoolFeatureRows[0]?.count ?? -1) !== 0) {
    throw new Error(
      "Existing schools must have 0 school_features rows (default disabled) after upgrade!",
    );
  }
  console.log(
    "Verified Phase 13b-2b: 3 subscription_plans seeded, existing schools have subscription_plan_id IS NULL and 0 school_features rows (default disabled) as progresseye_owner.",
  );

  await upgradePrisma.$disconnect();
  await adminPrisma.$disconnect();

  console.log("=== All Migration Deploy Verifications Passed! ===");
}

main().catch((err) => {
  console.error("Migration verification failed:", err);
  process.exit(1);
});
