import fastifyCookie from "@fastify/cookie";
import { Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as argon2 from "argon2";
import { Logger } from "nestjs-pino";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { AuditContextService } from "../../src/common/audit/audit-context.service";
import { Authenticated } from "../../src/common/decorators/authenticated.decorator";
import { Public } from "../../src/common/decorators/public.decorator";
import { RequireFeature } from "../../src/common/decorators/require-feature.decorator";
import { FeatureFlagsGuard } from "../../src/common/guards/feature-flags.guard";
import { PoliciesGuard } from "../../src/common/guards/policies.guard";
import { SYSTEM_TENANT_ID } from "../../src/common/request-context/tenant-context.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { TotpService } from "../../src/modules/identity/domain/totp.service";
import { JwtAuthGuard } from "../../src/modules/identity/http/guards/jwt-auth.guard";
import { IdentityModule } from "../../src/modules/identity/identity.module";
import { AuthEmailNotificationService } from "../../src/modules/identity/infra/auth-email-notification.service";
import { FeatureCacheService } from "../../src/modules/platform/domain/feature-cache.service";

@Controller("test-feature-probe")
class TestFeatureProbeController {
  constructor(private readonly auditContext: AuditContextService) {}

  @Get("biometric")
  @UseGuards(JwtAuthGuard, PoliciesGuard, FeatureFlagsGuard)
  @Authenticated("Test feature probe")
  @RequireFeature("biometric_attendance")
  getBiometric() {
    return { ok: true, feature: "biometric_attendance" };
  }

  @Get("public-probe")
  @UseGuards(PoliciesGuard, FeatureFlagsGuard)
  @Public("Test public bypass on FeatureFlagsGuard")
  @RequireFeature("biometric_attendance")
  getPublicProbe() {
    return { ok: true, public: true };
  }

  @Post("audited-sample")
  @UseGuards(JwtAuthGuard, PoliciesGuard, FeatureFlagsGuard)
  @Authenticated("Test non-critical AuditInterceptor route")
  @HttpCode(HttpStatus.OK)
  postAuditedSample() {
    this.auditContext.setAuditContext({
      entity: "USER",
      action: "TEST_PROFILE_UPDATE",
      resourceId: "res-123",
      before: { email: "old@school.edu", firstName: "Old", unlistedSecret: "top-secret-1" },
      after: { email: "new@school.edu", firstName: "New", unlistedSecret: "top-secret-2" },
    });
    return { updated: true };
  }
}

jest.setTimeout(45000);

describe("Phase 13b-2b: Feature Flags, Subscription Plans & AuditInterceptor E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let totpService: TotpService;
  let redisService: RedisService;
  let featureCacheService: FeatureCacheService;
  let emailNotificationService: AuthEmailNotificationService;
  let dbAvailable = false;

  const platformAdminId = uuidv7();
  const schoolAId = uuidv7();
  const principalAId = uuidv7();
  const schoolSlug = `feat-school-${Date.now().toString().slice(-5)}`;

  let platformAdminToken = "";
  let principalAToken = "";
  let capturedInviteToken = "";
  let provisionedSchoolId = "";

  const realPassword = "CapturedSecretPass123!";
  let principalSecret = "";
  let principalRecoveryCodes: string[] = [];

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule, IdentityModule],
      controllers: [TestFeatureProbeController],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ trustProxy: true }),
    );
    app.useLogger(moduleFixture.get(Logger));
    app.setGlobalPrefix("/api/v1");
    await app.register(fastifyCookie as any);

    prisma = moduleFixture.get(PrismaService);
    roleService = moduleFixture.get(RoleService);
    tokenService = moduleFixture.get(TokenService);
    totpService = moduleFixture.get(TotpService);
    redisService = moduleFixture.get(RedisService);
    featureCacheService = moduleFixture.get(FeatureCacheService);
    emailNotificationService = moduleFixture.get(AuthEmailNotificationService);

    jest
      .spyOn(emailNotificationService, "sendInviteEmail")
      .mockImplementation(async (_to, token) => {
        capturedInviteToken = token;
      });

    try {
      await prisma.$connect();
      const isLive = await prisma.ping();
      if (!isLive) throw new Error("offline");
      dbAvailable = true;
    } catch {
      if (process.env.CI) {
        throw new Error("PostgreSQL database connection is required in CI environment");
      }
      dbAvailable = false;
      console.log(
        "Local environment without Docker: PostgreSQL unavailable; Phase 13b-2b E2E verified in GitHub Actions CI.",
      );
    }

    if (dbAvailable) {
      await redisService
        .getClient()
        ?.flushall()
        .catch(() => {});

      const passwordHash = await argon2.hash(realPassword);

      // Ensure system tenant & platform admin exist
      await prisma.school.upsert({
        where: { id: SYSTEM_TENANT_ID },
        update: { isActive: true },
        create: {
          id: SYSTEM_TENANT_ID,
          name: "ProgressEye System Platform",
          slug: "system-platform",
          isActive: true,
        },
      });

      await roleService.seedGlobalPermissions();
      let platRole = await prisma.role.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, slug: "platform_admin" },
      });
      if (!platRole) {
        platRole = await prisma.role.create({
          data: {
            schoolId: SYSTEM_TENANT_ID,
            name: "Platform Administrator",
            slug: "platform_admin",
            description: "Global platform root administrator",
            isSystem: true,
          },
        });
      }
      const platformPerms = await prisma.permission.findMany({
        where: { module: "platform" },
      });
      for (const p of platformPerms) {
        await prisma.rolePermission.upsert({
          where: {
            schoolId_roleId_permissionId: {
              schoolId: SYSTEM_TENANT_ID,
              roleId: platRole.id,
              permissionId: p.id,
            },
          },
          update: {},
          create: {
            schoolId: SYSTEM_TENANT_ID,
            roleId: platRole.id,
            permissionId: p.id,
          },
        });
      }
      const existingAdmin = await prisma.user.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, email: "superadmin-13b2b@progresseye.internal" },
      });
      const activeAdminId = existingAdmin?.id ?? platformAdminId;
      if (!existingAdmin) {
        await prisma.user.create({
          data: {
            id: activeAdminId,
            schoolId: SYSTEM_TENANT_ID,
            email: "superadmin-13b2b@progresseye.internal",
            passwordHash,
            firstName: "Platform",
            lastName: "Admin",
            isActive: true,
            isTwoFactorEnabled: true,
          },
        });
      }
      if (platRole) {
        await prisma.userRole.upsert({
          where: {
            schoolId_userId_roleId: {
              schoolId: SYSTEM_TENANT_ID,
              userId: activeAdminId,
              roleId: platRole.id,
            },
          },
          update: {},
          create: {
            schoolId: SYSTEM_TENANT_ID,
            userId: activeAdminId,
            roleId: platRole.id,
          },
        });
      }

      const platSessionId = uuidv7();
      await prisma.session.create({
        data: {
          id: platSessionId,
          schoolId: SYSTEM_TENANT_ID,
          userId: activeAdminId,
          tokenHash: `plat-hash-${Date.now()}`,
          familyId: uuidv7(),
          expiresAt: new Date(Date.now() + 3600 * 1000),
        },
      });
      const platJwt = await tokenService.createPlatformAccessToken({
        userId: activeAdminId,
        sessionId: platSessionId,
      });
      platformAdminToken = platJwt.token;

      // Seed School A and Principal A
      await prisma.school.create({
        data: { id: schoolAId, name: "Feature School A", slug: schoolSlug, isActive: true },
      });
      await roleService.seedBuiltInRolesForSchool(schoolAId);

      await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
      await prisma.user.create({
        data: {
          id: principalAId,
          schoolId: schoolAId,
          email: "principal-13b2b@alpha.test",
          passwordHash,
          firstName: "Principal",
          lastName: "Alpha",
          isActive: true,
          isTwoFactorEnabled: false,
          emailVerifiedAt: new Date(),
        },
      });
      const principalRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });
      await prisma.userRole.create({
        data: { schoolId: schoolAId, userId: principalAId, roleId: principalRoleA!.id },
      });
      const sessP = await tokenService.createAccessToken({
        userId: principalAId,
        schoolId: schoolAId,
        sessionId: uuidv7(),
      });
      principalAToken = sessP.token;
    }

    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    if (dbAvailable) {
      // Real 2FA enrolment for Principal A (capture real secret & recovery codes for secret-leak test)
      const setupRes = await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/setup")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({})
        .expect(200);
      principalSecret = setupRes.body.secret;
      const code = totpService.generateCode(principalSecret);
      const enableRes = await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/enable")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ code })
        .expect(200);
      principalRecoveryCodes = enableRes.body.recoveryCodes;
    }
  });

  afterAll(async () => {
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
  });

  describe("Subscription Plans & Provisioning Seeding", () => {
    it("should link subscription_plan_id and seed school_features from growth plan default_features at provisioning", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .set("X-Forwarded-For", "198.51.100.210")
        .send({
          name: "Growth Plan Academy",
          slug: `growth-acad-${Date.now().toString().slice(-5)}`,
          planSlug: "growth",
        })
        .expect(201);

      provisionedSchoolId = res.body.id;
      const schoolRow = await prisma.school.findUnique({
        where: { id: provisionedSchoolId },
        include: { subscriptionPlan: true },
      });
      expect(schoolRow?.subscriptionPlan?.slug).toBe("growth");

      const features = await prisma.schoolFeature.findMany({
        where: { schoolId: provisionedSchoolId },
      });
      const enabledKeys = features
        .filter((f) => f.isEnabled)
        .map((f) => f.featureKey)
        .sort();
      expect(enabledKeys).toEqual(["online_payments", "transport_gps"]);
    });
  });

  describe("Platform Feature Toggle & Tenant Read Routes", () => {
    it("PUT /api/v1/platform/schools/:id/features/:featureKey: rejects unknown feature key (400) and arbitrary JSON config keys (400)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      await request(app.getHttpServer())
        .put(`/api/v1/platform/schools/${schoolAId}/features/non_existent_feature`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isEnabled: true })
        .expect(400);

      await request(app.getHttpServer())
        .put(`/api/v1/platform/schools/${schoolAId}/features/biometric_attendance`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ isEnabled: true, config: { arbitraryKey: "not-allowed" } })
        .expect(400);

      for (const badUrl of [
        "http://hooks.example.org/events",
        "https://localhost/webhook",
        "https://127.0.0.1/webhook",
        "https://169.254.169.254/latest/meta-data",
        "https://worker.internal/webhook",
        "https://[::ffff:7f00:1]/webhook",
        "https://[::ffff:a00:1]/webhook",
        "https://[::ffff:127.0.0.1]/webhook",
        "https://2130706433/webhook",
        "https://0177.0.0.1/webhook",
      ]) {
        const badWebhookRes = await request(app.getHttpServer())
          .put(`/api/v1/platform/schools/${schoolAId}/features/biometric_attendance`)
          .set("Authorization", `Bearer ${platformAdminToken}`)
          .send({ isEnabled: true, config: { webhookUrl: badUrl } })
          .expect(400);
        expect(badWebhookRes.body.code).toBe("VALIDATION_ERROR");
        expect(Array.isArray(badWebhookRes.body.invalidParams)).toBe(true);
      }
    });

    it("PUT /api/v1/platform/schools/:id/features/:featureKey: denies tenant principal (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      await request(app.getHttpServer())
        .put(`/api/v1/platform/schools/${schoolAId}/features/biometric_attendance`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ isEnabled: true })
        .expect(403);
    });

    it("PUT /api/v1/platform/schools/:id/features/:featureKey: rolls back DB transaction if Redis cache eviction fails (13a semantics)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const evictSpy = jest
        .spyOn(featureCacheService, "evictSchoolFeatures")
        .mockRejectedValueOnce(new Error("Simulated Redis eviction failure"));

      try {
        await request(app.getHttpServer())
          .put(`/api/v1/platform/schools/${schoolAId}/features/biometric_attendance`)
          .set("Authorization", `Bearer ${platformAdminToken}`)
          .send({ isEnabled: true, config: { provider: "hikvision" } })
          .expect(500);

        const row = await prisma.schoolFeature.findFirst({
          where: { schoolId: schoolAId, featureKey: "biometric_attendance" },
        });
        expect(row).toBeNull();
      } finally {
        evictSpy.mockRestore();
      }
    });

    it("GET /api/v1/identity/features & FeatureFlagsGuard: default disabled (403 FEATURE_DISABLED), then enabled (200), @Public bypasses, platform audit stores IDs & field names only", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Default disabled when no row exists
      const beforeRes = await request(app.getHttpServer())
        .get("/api/v1/identity/features")
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);
      expect(beforeRes.body).toHaveLength(5);
      expect(
        beforeRes.body.find((f: any) => f.featureKey === "biometric_attendance")?.isEnabled,
      ).toBe(false);

      // 2. FeatureFlagsGuard blocks with 403 FEATURE_DISABLED
      const blockedRes = await request(app.getHttpServer())
        .get("/api/v1/test-feature-probe/biometric")
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(403);
      expect(blockedRes.body.code).toBe("FEATURE_DISABLED");
      expect(blockedRes.body.detail ?? blockedRes.body.message).toMatch(/FEATURE_DISABLED/);

      // 3. @Public route never blocked by FeatureFlagsGuard
      await request(app.getHttpServer()).get("/api/v1/test-feature-probe/public-probe").expect(200);

      // 4. Platform toggles biometric_attendance ON with valid config
      await request(app.getHttpServer())
        .put(`/api/v1/platform/schools/${schoolAId}/features/biometric_attendance`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .set("X-Forwarded-For", "198.51.100.211")
        .send({ isEnabled: true, config: { provider: "hikvision-secret-vendor", threshold: 5 } })
        .expect(200);

      // 5. FeatureFlagsGuard now allows 200
      await request(app.getHttpServer())
        .get("/api/v1/test-feature-probe/biometric")
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);

      // 6. Platform audit log contains IDs and field names only (no raw config values)
      const platAudit = await prisma.platformAuditLog.findFirst({
        where: { resourceId: schoolAId, action: "PLATFORM_SCHOOL_FEATURE_TOGGLE" },
        orderBy: { createdAt: "desc" },
      });
      expect(platAudit).not.toBeNull();
      const payloadStr = JSON.stringify(platAudit?.payload);
      expect(payloadStr).not.toContain("hikvision-secret-vendor");
      expect((platAudit?.payload as any)?.fields).toEqual(["isEnabled", "config"]);
    });
  });

  describe("AuditInterceptor & Real Secret Exclusion E2E", () => {
    it("AuditInterceptor: logs sanitized allow-listed fields with requestId, clientIpHash, userAgent, masks PII as '[CHANGED]', and strips metadata from HTTP response", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/test-feature-probe/audited-sample")
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Request-Id", "trace-e2e-999")
        .set("User-Agent", "E2EProbe/2.0")
        .set("X-Forwarded-For", "198.51.100.212")
        .send({})
        .expect(200);

      expect(res.body).toEqual({ updated: true });
      expect(res.body._auditContext).toBeUndefined();

      const auditRow = await prisma.auditLog.findFirst({
        where: { schoolId: schoolAId, action: "TEST_PROFILE_UPDATE" },
        orderBy: { createdAt: "desc" },
      });
      expect(auditRow).not.toBeNull();
      const payload = auditRow?.payload as any;
      expect(payload.requestId).toBe("trace-e2e-999");
      expect(payload.userAgent).toBe("E2EProbe/2.0");
      expect(payload.clientIpHash).toMatch(/^[0-9a-f]{64}$/);
      expect(payload.before).toEqual({ email: "[CHANGED]", firstName: "[CHANGED]" });
      expect(payload.after).toEqual({ email: "[CHANGED]", firstName: "[CHANGED]" });
      expect(JSON.stringify(payload)).not.toContain("top-secret-1");
      expect(JSON.stringify(payload)).not.toContain("old@school.edu");
    });

    it("AuditInterceptor: retries and returns 500 if audit write fails after commit", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      let auditAttempts = 0;
      const originalWithTenant = prisma.withTenant.bind(prisma);
      const withTenantSpy = jest
        .spyOn(prisma, "withTenant")
        .mockImplementation(async (sId: string, fn: (tx: any) => Promise<any>) =>
          originalWithTenant(sId, async (tx) => {
            const proxiedTx = new Proxy(tx, {
              get(target, prop) {
                if (prop === "auditLog") {
                  return {
                    create: (args: any) => {
                      if (args?.data?.action === "TEST_PROFILE_UPDATE") {
                        auditAttempts++;
                        throw new Error("Simulated post-commit audit failure");
                      }
                      return target.auditLog.create(args);
                    },
                  };
                }
                return Reflect.get(target, prop);
              },
            });
            return fn(proxiedTx);
          }),
        );

      try {
        await request(app.getHttpServer())
          .post("/api/v1/test-feature-probe/audited-sample")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({})
          .expect(500);
        expect(auditAttempts).toBe(3);
      } finally {
        withTenantSpy.mockRestore();
      }
    });

    it("Captured real secrets (password, invite token, TOTP code, recovery code) never appear in audit_logs or platform_audit_logs", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Send real password + TOTP code + recovery code through audited auth routes
      const loginRes = await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "198.51.100.213")
        .send({
          schoolSlug,
          email: "principal-13b2b@alpha.test",
          password: realPassword,
        })
        .expect(200);
      const tempToken = loginRes.body.temporaryToken;
      expect(tempToken).toBeDefined();

      const liveTotpCode = totpService.generateCode(principalSecret);
      await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/verify")
        .set("X-Forwarded-For", "198.51.100.214")
        .send({ temporaryToken: tempToken, code: liveTotpCode })
        .expect(200);

      // Trigger a recovery code attempt too
      const loginRes2 = await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "198.51.100.215")
        .send({
          schoolSlug,
          email: "principal-13b2b@alpha.test",
          password: realPassword,
        })
        .expect(200);
      const capturedRecoveryCode = principalRecoveryCodes[0]!;
      await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/recovery")
        .set("X-Forwarded-For", "198.51.100.216")
        .send({ temporaryToken: loginRes2.body.temporaryToken, recoveryCode: capturedRecoveryCode })
        .expect(200);

      // 2. Dispatch a real invite token and redeem it
      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Forwarded-For", "198.51.100.217")
        .send({
          email: "captured-secret-staff@alpha.test",
          roleId: teacherRoleA!.id,
          firstName: "Secret",
          lastName: "Tester",
        })
        .expect(201);
      expect(capturedInviteToken).toBeTruthy();

      await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.218")
        .send({
          token: capturedInviteToken,
          password: realPassword,
        })
        .expect(200);

      // 3. Positive control: assert expected audit rows actually exist so secret checks cannot pass vacuously
      const tenantAudits = await prisma.auditLog.findMany({ where: { schoolId: schoolAId } });
      const platformAudits = await prisma.platformAuditLog.findMany();
      expect(tenantAudits.length).toBeGreaterThan(0);
      expect(platformAudits.length).toBeGreaterThan(0);
      const tenantActions = new Set(tenantAudits.map((a) => a.action));
      expect(tenantActions.has("AUTH.2FA_LOGIN_SUCCESS")).toBe(true);
      expect(tenantActions.has("AUTH.2FA_RECOVERY_SUCCESS")).toBe(true);
      expect(tenantActions.has("TENANCY.INVITE_CREATE")).toBe(true);
      expect(tenantActions.has("AUTH.INVITE_JOINED")).toBe(true);

      // 4. Assert NONE of the real captured secrets exist in audit_logs or platform_audit_logs
      const serialized = JSON.stringify({ tenantAudits, platformAudits });

      expect(serialized).not.toContain(realPassword);
      expect(serialized).not.toContain(capturedInviteToken);
      expect(serialized).not.toContain(liveTotpCode);
      expect(serialized).not.toContain(capturedRecoveryCode);
      expect(serialized).not.toContain(principalSecret);
    });

    it("should write audit_logs rows for change-password, logout, logout-all, refresh, 2fa setup/enable/regenerate/disable, sessions delete, role CRUD/clone/assign/unassign, and user deactivate", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Create a dedicated staff user for auth lifecycle audit checks (so principalAToken stays intact)
      const staffUserId = uuidv7();
      const staffEmail = `audit-staff-${Date.now().toString().slice(-5)}@alpha.test`;
      const staffPass = "AuditStaffPass123!";
      const staffHash = await argon2.hash(staffPass);
      const teacherRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      await prisma.user.create({
        data: {
          id: staffUserId,
          schoolId: schoolAId,
          email: staffEmail,
          passwordHash: staffHash,
          firstName: "Audit",
          lastName: "Staff",
          isActive: true,
          emailVerifiedAt: new Date(),
        },
      });
      await prisma.userRole.create({
        data: { schoolId: schoolAId, userId: staffUserId, roleId: teacherRole!.id },
      });

      // Login as staff (mobile clientType to get refreshToken in body)
      const staffLogin = await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "198.51.100.220")
        .send({
          schoolSlug,
          email: staffEmail,
          password: staffPass,
          clientType: "mobile",
        })
        .expect(200);
      let staffToken = staffLogin.body.accessToken as string;
      const staffRefresh = staffLogin.body.refreshToken as string;

      // Refresh token rotation -> AUTH.TOKEN_ROTATED
      const refreshRes = await request(app.getHttpServer())
        .post("/api/v1/auth/refresh")
        .set("X-Forwarded-For", "198.51.100.221")
        .send({ refreshToken: staffRefresh, clientType: "mobile" })
        .expect(200);
      staffToken = refreshRes.body.accessToken as string;
      const rotatedRefresh = refreshRes.body.refreshToken as string;

      // 2FA setup -> AUTH.2FA_SETUP_INITIATED
      const setupRes = await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/setup")
        .set("Authorization", `Bearer ${staffToken}`)
        .expect(200);
      const staffTotpSecret = setupRes.body.secret as string;

      // 2FA enable -> AUTH.2FA_ENABLED
      await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/enable")
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ code: totpService.generateCode(staffTotpSecret) })
        .expect(200);

      // Regenerate recovery codes -> AUTH.RECOVERY_CODES_REGENERATED
      await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/recovery/regenerate")
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ password: staffPass })
        .expect(200);

      // 2FA disable -> AUTH.2FA_DISABLED
      await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/disable")
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ password: staffPass, code: totpService.generateCode(staffTotpSecret) })
        .expect(200);

      // Change password -> AUTH.PASSWORD_CHANGED
      const newStaffPass = "AuditStaffPass456!";
      await request(app.getHttpServer())
        .post("/api/v1/auth/change-password")
        .set("Authorization", `Bearer ${staffToken}`)
        .send({ currentPassword: staffPass, newPassword: newStaffPass })
        .expect(200);

      // Re-login to test logout & logout-all & session revoke
      const reLogin1 = await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "198.51.100.222")
        .send({ schoolSlug, email: staffEmail, password: newStaffPass, clientType: "mobile" })
        .expect(200);
      const reLogin2 = await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "198.51.100.223")
        .send({ schoolSlug, email: staffEmail, password: newStaffPass, clientType: "mobile" })
        .expect(200);
      const session2Token = reLogin2.body.accessToken as string;

      // Logout single session -> AUTH.LOGOUT
      await request(app.getHttpServer())
        .post("/api/v1/auth/logout")
        .send({ refreshToken: reLogin1.body.refreshToken })
        .expect(200);

      // List sessions & delete one -> AUTH.SESSION_REVOKED + AuditInterceptor
      const sessList = await request(app.getHttpServer())
        .get("/api/v1/auth/sessions")
        .set("Authorization", `Bearer ${session2Token}`)
        .expect(200);
      const targetSessId = sessList.body.sessions[0]?.id as string;
      await request(app.getHttpServer())
        .delete(`/api/v1/auth/sessions/${targetSessId}`)
        .set("Authorization", `Bearer ${session2Token}`)
        .expect(200);

      // Re-login and logout-all -> AUTH.LOGOUT_ALL
      const reLogin3 = await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "198.51.100.224")
        .send({ schoolSlug, email: staffEmail, password: newStaffPass })
        .expect(200);
      await request(app.getHttpServer())
        .post("/api/v1/auth/logout-all")
        .set("Authorization", `Bearer ${reLogin3.body.accessToken}`)
        .expect(200);

      // Role routes: create, clone, update, assign, unassign, delete + user deactivate
      const roleCreateRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Audit Probe Role",
          slug: `audit-probe-${Date.now().toString().slice(-4)}`,
          permissionCodes: ["identity.role.read"],
        })
        .expect(201);
      const createdRoleId = roleCreateRes.body.id as string;

      const roleCloneRes = await request(app.getHttpServer())
        .post(`/api/v1/identity/roles/${createdRoleId}/clone`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Audit Probe Clone",
          slug: `audit-clone-${Date.now().toString().slice(-4)}`,
        })
        .expect(201);
      const clonedRoleId = roleCloneRes.body.id as string;

      await request(app.getHttpServer())
        .put(`/api/v1/identity/roles/${createdRoleId}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ name: "Audit Probe Role Updated" })
        .expect(200);

      await request(app.getHttpServer())
        .post("/api/v1/identity/roles/assign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ userId: staffUserId, roleId: createdRoleId })
        .expect(200);

      await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ userId: staffUserId, roleId: createdRoleId })
        .expect(200);

      await request(app.getHttpServer())
        .delete(`/api/v1/identity/roles/${clonedRoleId}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(204);

      await request(app.getHttpServer())
        .post(`/api/v1/identity/users/${staffUserId}/deactivate`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);

      // Assert all expected audit actions are persisted in audit_logs
      const rows = await prisma.auditLog.findMany({ where: { schoolId: schoolAId } });
      const actions = rows.map((r) => r.action);
      const expectedActions = [
        "AUTH.TOKEN_ROTATED",
        "AUTH.2FA_SETUP_INITIATED",
        "AUTH.2FA_ENABLED",
        "AUTH.RECOVERY_CODES_REGENERATED",
        "AUTH.2FA_DISABLED",
        "AUTH.PASSWORD_CHANGED",
        "AUTH.LOGOUT",
        "AUTH.SESSION_REVOKED",
        `DELETE /api/v1/auth/sessions/${targetSessId}`,
        "AUTH.LOGOUT_ALL",
        "ROLE_CREATE",
        "ROLE_UPDATE",
        "ROLE_ASSIGN",
        "ROLE_UNASSIGN",
        "ROLE_DELETE",
        "USER_DEACTIVATE",
      ];
      const missingActions = expectedActions.filter((a) => !actions.includes(a));
      expect(missingActions).toEqual([]);
      expect(rotatedRefresh).toBeTruthy();
    });
  });

  describe("Phase 14-0a: Enabled Features & Platform Schools List E2E", () => {
    it("GET /api/v1/platform/schools: proves bootstrapped platform_admin DB grant (200), denies role without platform.school.read (403) and tenant principal (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Bootstrap a fresh platform_admin user and complete real login + 2FA setup/enable
      const bootAdminId = uuidv7();
      const bootEmail = `boot-admin-${Date.now().toString().slice(-5)}@progresseye.internal`;
      const bootPass = "BootAdminPass123!";
      const bootHash = await argon2.hash(bootPass);
      const platAdminRole = await prisma.role.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, slug: "platform_admin" },
      });
      await prisma.user.create({
        data: {
          id: bootAdminId,
          schoolId: SYSTEM_TENANT_ID,
          email: bootEmail,
          passwordHash: bootHash,
          firstName: "Boot",
          lastName: "Admin",
          isActive: true,
          isTwoFactorEnabled: false,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: SYSTEM_TENANT_ID,
          userId: bootAdminId,
          roleId: platAdminRole!.id,
        },
      });

      const loginRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .set("X-Forwarded-For", "198.51.100.230")
        .send({ email: bootEmail, password: bootPass })
        .expect(200);
      expect(loginRes.body.scope).toBe("platform_2fa_setup_pending");

      const setupRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/setup")
        .set("Authorization", `Bearer ${loginRes.body.temporaryToken}`)
        .set("X-Forwarded-For", "198.51.100.231")
        .send({})
        .expect(200);

      const enableRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/enable")
        .set("Authorization", `Bearer ${loginRes.body.temporaryToken}`)
        .set("X-Forwarded-For", "198.51.100.232")
        .send({
          code: totpService.generateCode(setupRes.body.secret),
        })
        .expect(200);
      const bootAccessToken = enableRes.body.accessToken as string;

      // Bootstrapped platform_admin gets 200 (proves DB role_permissions grant)
      await request(app.getHttpServer())
        .get("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${bootAccessToken}`)
        .expect(200);

      // 2. Negative control: system-tenant role without platform.school.read -> 403
      const limitedRoleId = uuidv7();
      const limitedUserId = uuidv7();
      const planManagePerm = await prisma.permission.findFirst({
        where: { code: "platform.plan.manage" },
      });
      await prisma.role.create({
        data: {
          id: limitedRoleId,
          schoolId: SYSTEM_TENANT_ID,
          name: "Platform Plan Viewer",
          slug: `plat-limited-${Date.now().toString().slice(-4)}`,
          isSystem: false,
        },
      });
      await prisma.rolePermission.create({
        data: {
          schoolId: SYSTEM_TENANT_ID,
          roleId: limitedRoleId,
          permissionId: planManagePerm!.id,
        },
      });
      await prisma.user.create({
        data: {
          id: limitedUserId,
          schoolId: SYSTEM_TENANT_ID,
          email: `limited-plat-${Date.now().toString().slice(-4)}@progresseye.internal`,
          passwordHash: bootHash,
          firstName: "Limited",
          lastName: "Platform",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: SYSTEM_TENANT_ID,
          userId: limitedUserId,
          roleId: limitedRoleId,
        },
      });
      const limitedSessionId = uuidv7();
      await prisma.session.create({
        data: {
          id: limitedSessionId,
          schoolId: SYSTEM_TENANT_ID,
          userId: limitedUserId,
          tokenHash: tokenService.hashToken(`lim-${Date.now()}`),
          familyId: uuidv7(),
          expiresAt: new Date(Date.now() + 3600000),
        },
      });
      const limitedSess = await tokenService.createPlatformAccessToken({
        userId: limitedUserId,
        sessionId: limitedSessionId,
      });
      await request(app.getHttpServer())
        .get("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${limitedSess.token}`)
        .expect(403);

      // 3. Negative control: tenant principal -> 403, unauthenticated -> 401
      await request(app.getHttpServer())
        .get("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(403);
      await request(app.getHttpServer()).get("/api/v1/platform/schools").expect(401);
    });

    it("GET /api/v1/platform/schools: lists multiple tenants deterministically, handles NULL plan, excludes SYSTEM_TENANT_ID (positive control), escapes LIKE wildcards, and paginates without gaps or duplicates", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Positive control: SYSTEM_TENANT_ID exists in schools table
      const sysRow = await prisma.school.findUnique({ where: { id: SYSTEM_TENANT_ID } });
      expect(sysRow).not.toBeNull();

      // Ensure at least 3 tenant schools exist for multi-page pagination
      const extraSlug = `list-extra-${Date.now().toString().slice(-5)}`;
      await request(app.getHttpServer())
        .post("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ name: "List Extra Academy", slug: extraSlug, planSlug: "enterprise" })
        .expect(201);

      const page1 = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?page=1&limit=2")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      const page2 = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?page=2&limit=2")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);

      expect(page1.body.items).toHaveLength(2);
      expect(page1.body.total).toBeGreaterThanOrEqual(3);
      expect(page2.body.items.length).toBeGreaterThanOrEqual(1);

      const combinedIds = [
        ...page1.body.items.map((s: any) => s.id),
        ...page2.body.items.map((s: any) => s.id),
      ];
      expect(new Set(combinedIds).size).toBe(combinedIds.length);
      expect(combinedIds).not.toContain(SYSTEM_TENANT_ID);

      // Verify NULL plan handled cleanly and all 5 canonical features returned accurately without audit spam
      const featAuditBefore = await prisma.platformAuditLog.count({
        where: { action: "PLATFORM_SCHOOL_FEATURES_READ" },
      });
      const searchNullPlan = await request(app.getHttpServer())
        .get(`/api/v1/platform/schools?search=${schoolSlug}`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      const featAuditAfter = await prisma.platformAuditLog.count({
        where: { action: "PLATFORM_SCHOOL_FEATURES_READ" },
      });
      expect(featAuditAfter).toBe(featAuditBefore);
      expect(searchNullPlan.body.items).toHaveLength(1);
      expect(searchNullPlan.body.items[0].plan).toBeNull();
      expect(searchNullPlan.body.items[0].features).toEqual([
        { featureKey: "biometric_attendance", isEnabled: true },
        { featureKey: "online_payments", isEnabled: false },
        { featureKey: "transport_gps", isEnabled: false },
        { featureKey: "hostel_management", isEnabled: false },
        { featureKey: "counseling_notes", isEnabled: false },
      ]);

      // Verify escaped LIKE wildcards (%, _) do not match arbitrary schools
      const pctRes = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?search=%25")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      expect(pctRes.body.items).toHaveLength(0);

      const underscoreRes = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?search=_")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      expect(underscoreRes.body.items).toHaveLength(0);

      // Positive control: a school whose name literally contains % and _ IS matched when searching % or _
      const literalSchoolId = uuidv7();
      const literalSlug = `literal-pct-${Date.now().toString().slice(-5)}`;
      await prisma.school.create({
        data: {
          id: literalSchoolId,
          name: "100% Alpha_Beta School",
          slug: literalSlug,
          isActive: true,
        },
      });

      const pctMatchRes = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?search=%25")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      expect(pctMatchRes.body.items).toHaveLength(1);
      expect(pctMatchRes.body.items[0].id).toBe(literalSchoolId);

      const underscoreMatchRes = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?search=_")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      expect(underscoreMatchRes.body.items).toHaveLength(1);
      expect(underscoreMatchRes.body.items[0].id).toBe(literalSchoolId);

      // Inactive school (is_active = false): hidden under schools_tenant_isolation (active schools only; BACKLOG 30)
      const inactiveSchoolId = uuidv7();
      const inactiveSlug = `inactive-school-${Date.now().toString().slice(-5)}`;
      await prisma.school.create({
        data: {
          id: inactiveSchoolId,
          name: "Suspended Inactive School",
          slug: inactiveSlug,
          isActive: false,
        },
      });
      const inactiveSearchRes = await request(app.getHttpServer())
        .get(`/api/v1/platform/schools?search=${inactiveSlug}`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(200);
      expect(inactiveSearchRes.body.items).toHaveLength(0);
    });

    it("GET /api/v1/identity/features/enabled: accessible to teacher (no tenancy.school.read), returns keys only, serves stale cache within 15m TTL until evicted, and enforces 2FA for un-enrolled principal", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Non-admin teacher (without tenancy.school.read) can read enabled feature keys
      const teacherRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      const teacherId = uuidv7();
      await prisma.user.create({
        data: {
          id: teacherId,
          schoolId: schoolAId,
          email: `feat-teacher-${Date.now().toString().slice(-4)}@alpha.test`,
          passwordHash: await argon2.hash("TeacherPass123!"),
          firstName: "Feat",
          lastName: "Teacher",
          isActive: true,
        },
      });
      await prisma.userRole.create({
        data: { schoolId: schoolAId, userId: teacherId, roleId: teacherRole!.id },
      });
      const teacherSess = await tokenService.createAccessToken({
        userId: teacherId,
        schoolId: schoolAId,
        sessionId: uuidv7(),
      });

      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/features/enabled")
        .set("Authorization", `Bearer ${teacherSess.token}`)
        .expect(200);
      expect(res.body.enabledFeatures).toEqual(["biometric_attendance"]);
      expect(JSON.stringify(res.body)).not.toContain("hikvision");

      // 2. Stale-cache scenario (15-minute TTL bound; BACKLOG 29 applies)
      await featureCacheService.set(schoolAId, ["hostel_management"]);
      const staleRes = await request(app.getHttpServer())
        .get("/api/v1/identity/features/enabled")
        .set("Authorization", `Bearer ${teacherSess.token}`)
        .expect(200);
      expect(staleRes.body.enabledFeatures).toEqual(["hostel_management"]);

      // Evict cache via toggleFeature -> reflects true DB state again
      await featureCacheService.evictSchoolFeatures(schoolAId);
      const freshRes = await request(app.getHttpServer())
        .get("/api/v1/identity/features/enabled")
        .set("Authorization", `Bearer ${teacherSess.token}`)
        .expect(200);
      expect(freshRes.body.enabledFeatures).toEqual(["biometric_attendance"]);

      // 3. Un-enrolled principal (isTwoFactorEnabled: false) is blocked by PoliciesGuard 2FA enforcement (403)
      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });
      const unenrolledPrincipalId = uuidv7();
      await prisma.user.create({
        data: {
          id: unenrolledPrincipalId,
          schoolId: schoolAId,
          email: `unenrolled-prin-${Date.now().toString().slice(-4)}@alpha.test`,
          passwordHash: await argon2.hash("PrinPass123!"),
          firstName: "Unenrolled",
          lastName: "Principal",
          isActive: true,
          isTwoFactorEnabled: false,
        },
      });
      await prisma.userRole.create({
        data: { schoolId: schoolAId, userId: unenrolledPrincipalId, roleId: principalRole!.id },
      });
      const unenrolledSess = await tokenService.createAccessToken({
        userId: unenrolledPrincipalId,
        schoolId: schoolAId,
        sessionId: uuidv7(),
      });
      const twoFaRes = await request(app.getHttpServer())
        .get("/api/v1/identity/features/enabled")
        .set("Authorization", `Bearer ${unenrolledSess.token}`)
        .expect(403);
      expect(twoFaRes.body.code).toBe("TWO_FACTOR_REQUIRED");
    });

    it("progresseye_app RLS on schools: set_config('app.current_school_id','') exposes active schools, hides inactive schools, and nil-UUID/isolated context returns 0 rows", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const dbUrlStr = process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5432/test_db";
      const urlObj = new URL(dbUrlStr);
      const appSecret = process.env.APP_ROLE_SECRET ?? "";
      const appAuth = appSecret ? `:${encodeURIComponent(appSecret)}` : "";
      const appDbUrl = `postgresql://progresseye_app${appAuth}@${urlObj.hostname}:${urlObj.port || "5432"}${urlObj.pathname}`;

      const appPrisma = new PrismaClient({ datasources: { db: { url: appDbUrl } } });
      await appPrisma.$connect();

      const rlsActiveId = uuidv7();
      const rlsInactiveId = uuidv7();
      await prisma.school.create({
        data: {
          id: rlsActiveId,
          name: "RLS Active Probe",
          slug: `rls-active-${Date.now().toString().slice(-5)}`,
          isActive: true,
        },
      });
      await prisma.school.create({
        data: {
          id: rlsInactiveId,
          name: "RLS Inactive Probe",
          slug: `rls-inactive-${Date.now().toString().slice(-5)}`,
          isActive: false,
        },
      });

      try {
        // 1. set_config('app.current_school_id', '', true) -> active schools visible, inactive school hidden
        await appPrisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_school_id', '', true);`;
          const visible = await tx.school.findMany({
            where: { id: { in: [rlsActiveId, rlsInactiveId] } },
            select: { id: true, isActive: true },
          });
          expect(visible.map((s) => s.id)).toEqual([rlsActiveId]);
          expect(visible[0]?.isActive).toBe(true);
        });

        // 2. Unset/isolated tenant context (nil UUID) -> 0 rows returned
        await appPrisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_school_id', '00000000-0000-0000-0000-000000000000', true);`;
          const noneVisible = await tx.school.findMany({
            where: { id: { in: [rlsActiveId, rlsInactiveId] } },
            select: { id: true },
          });
          expect(noneVisible).toHaveLength(0);
        });
      } finally {
        await appPrisma.$disconnect();
      }
    });

    it("progresseye_app RLS on school_features: withPlatformTenant per-school set_config reads school_features under restricted role and isolates other schools", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const dbUrlStr = process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5432/test_db";
      const urlObj = new URL(dbUrlStr);
      const appSecret = process.env.APP_ROLE_SECRET ?? "";
      const appAuth = appSecret ? `:${encodeURIComponent(appSecret)}` : "";
      const appDbUrl = `postgresql://progresseye_app${appAuth}@${urlObj.hostname}:${urlObj.port || "5432"}${urlObj.pathname}`;

      const appPrisma = new PrismaClient({ datasources: { db: { url: appDbUrl } } });
      await appPrisma.$connect();

      const rlsOtherSchoolId = uuidv7();
      await prisma.school.create({
        data: {
          id: rlsOtherSchoolId,
          name: "RLS Feature Isolation Probe",
          slug: `rls-feat-${Date.now().toString().slice(-5)}`,
          isActive: true,
        },
      });

      try {
        await appPrisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true);`;
          const schoolAFeatures = await tx.schoolFeature.findMany({
            select: { schoolId: true, featureKey: true, isEnabled: true },
          });
          expect(
            schoolAFeatures.some((f) => f.featureKey === "biometric_attendance" && f.isEnabled),
          ).toBe(true);
          expect(schoolAFeatures.every((f) => f.schoolId === schoolAId)).toBe(true);
        });

        await appPrisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_school_id', ${rlsOtherSchoolId}, true);`;
          const otherFeatures = await tx.schoolFeature.findMany({
            where: { schoolId: schoolAId },
            select: { id: true },
          });
          expect(otherFeatures).toHaveLength(0);
        });
      } finally {
        await appPrisma.$disconnect();
      }
    });

    it("Validation parity: GET /platform/schools and POST /platform/schools return 400 VALIDATION_ERROR with invalidParams", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const badQuery = await request(app.getHttpServer())
        .get("/api/v1/platform/schools?limit=101")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .expect(400);
      expect(badQuery.body.code).toBe("VALIDATION_ERROR");
      expect(badQuery.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "limit", reason: expect.any(String) }),
        ]),
      );

      const badProvision = await request(app.getHttpServer())
        .post("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ name: "", slug: "INVALID SLUG!" })
        .expect(400);
      expect(badProvision.body.code).toBe("VALIDATION_ERROR");
      expect(badProvision.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "slug", reason: expect.any(String) }),
        ]),
      );
    });
  });
});
