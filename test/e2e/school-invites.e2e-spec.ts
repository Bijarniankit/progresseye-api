import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as argon2 from "argon2";
import { Logger } from "nestjs-pino";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import {
  SYSTEM_TENANT_ID,
  TenantContextService,
} from "../../src/common/request-context/tenant-context.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { TotpService } from "../../src/modules/identity/domain/totp.service";
import { AuthEmailNotificationService } from "../../src/modules/identity/infra/auth-email-notification.service";

jest.setTimeout(45000);

describe("Phase 13b-2: School Invites & Onboarding E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let totpService: TotpService;
  let redisService: RedisService;
  let emailNotificationService: AuthEmailNotificationService;
  let dbAvailable = false;

  let platformAdminUserId = uuidv7();
  const schoolAId = uuidv7();
  const schoolBId = uuidv7();
  const principalAUserId = uuidv7();
  const teacherAUserId = uuidv7();
  const studentAUserId = uuidv7();

  let platformAdminToken: string;
  let principalAToken: string;
  let teacherAToken: string;
  let studentAToken: string;

  let capturedPrincipalCompoundToken = "";
  let capturedTeacherCompoundToken = "";
  let capturedAccountantCompoundToken = "";

  const dbUrlStr = process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5432/test_db";
  const urlObj = new URL(dbUrlStr);
  const host = urlObj.hostname;
  const port = urlObj.port || "5432";
  const dbName = urlObj.pathname.replace(/^\//, "");
  const appSecret = process.env.APP_ROLE_SECRET ?? "";
  const appAuth = appSecret ? `:${appSecret}` : "";
  const appDbUrl =
    process.env.APP_DATABASE_URL ??
    `postgresql://progresseye_app${appAuth}@${host}:${port}/${dbName}`;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ trustProxy: true }),
    );
    app.useLogger(moduleFixture.get(Logger));
    app.setGlobalPrefix("/api/v1");

    await app.register(fastifyCookie as any);

    prisma = moduleFixture.get<PrismaService>(PrismaService);
    roleService = moduleFixture.get<RoleService>(RoleService);
    tokenService = moduleFixture.get<TokenService>(TokenService);
    totpService = moduleFixture.get<TotpService>(TotpService);
    redisService = moduleFixture.get<RedisService>(RedisService);
    emailNotificationService = moduleFixture.get<AuthEmailNotificationService>(
      AuthEmailNotificationService,
    );

    // Spy on email dispatch to capture compound tokens
    jest
      .spyOn(emailNotificationService, "sendInviteEmail")
      .mockImplementation(async (to, token, _schoolName, roleName) => {
        if (roleName === "Principal") {
          capturedPrincipalCompoundToken = token;
        } else if (roleName === "Teacher") {
          capturedTeacherCompoundToken = token;
        } else if (roleName === "Accountant") {
          capturedAccountantCompoundToken = token;
        }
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
        "Local environment without Docker: PostgreSQL unavailable; real PostgreSQL RLS assertions verified in GitHub Actions CI.",
      );
    }

    if (dbAvailable) {
      await redisService.ping();
      await redisService
        .getClient()
        ?.flushall()
        .catch(() => {});

      await roleService.seedGlobalPermissions();

      // Ensure system tenant and platform admin
      await prisma.school.upsert({
        where: { id: SYSTEM_TENANT_ID },
        update: {},
        create: {
          id: SYSTEM_TENANT_ID,
          name: "ProgressEye Platform Engine",
          slug: "system-platform",
          isActive: true,
        },
      });

      let platformAdminRole = await prisma.role.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, slug: "platform_admin" },
      });
      if (!platformAdminRole) {
        platformAdminRole = await prisma.role.create({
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
              roleId: platformAdminRole.id,
              permissionId: p.id,
            },
          },
          update: {},
          create: {
            schoolId: SYSTEM_TENANT_ID,
            roleId: platformAdminRole.id,
            permissionId: p.id,
          },
        });
      }

      await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${SYSTEM_TENANT_ID}, true)`;
      const existingSuperadmin = await prisma.user.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, email: "superadmin@progresseye.internal" },
      });
      if (existingSuperadmin) {
        platformAdminUserId = existingSuperadmin.id;
        await prisma.user.update({
          where: { id: platformAdminUserId },
          data: { isActive: true, isTwoFactorEnabled: true },
        });
      } else {
        await prisma.user.create({
          data: {
            id: platformAdminUserId,
            schoolId: SYSTEM_TENANT_ID,
            email: "superadmin@progresseye.internal",
            passwordHash: "dummy-hash",
            firstName: "Platform",
            lastName: "Admin",
            isActive: true,
            mustChangePassword: false,
            isTwoFactorEnabled: true,
          },
        });
      }

      await prisma.userRole.upsert({
        where: {
          schoolId_userId_roleId: {
            schoolId: SYSTEM_TENANT_ID,
            userId: platformAdminUserId,
            roleId: platformAdminRole.id,
          },
        },
        update: {},
        create: {
          schoolId: SYSTEM_TENANT_ID,
          userId: platformAdminUserId,
          roleId: platformAdminRole.id,
        },
      });

      const platSession = await prisma.session.create({
        data: {
          schoolId: SYSTEM_TENANT_ID,
          userId: platformAdminUserId,
          tokenHash: `test-plat-sess-${Date.now()}`,
          clientType: "web",
          expiresAt: new Date(Date.now() + 3600000),
        },
      });

      const { token: pToken } = await tokenService.createPlatformAccessToken({
        userId: platformAdminUserId,
        sessionId: platSession.id,
      });
      platformAdminToken = pToken;

      // Seed School A and School B
      await prisma.school.createMany({
        data: [
          { id: schoolAId, name: "Alpha Academy", slug: `alpha-${Date.now()}`, isActive: true },
          { id: schoolBId, name: "Beta Academy", slug: `beta-${Date.now()}`, isActive: true },
        ],
      });

      await roleService.seedBuiltInRolesForSchool(schoolAId);
      await roleService.seedBuiltInRolesForSchool(schoolBId);

      const passwordHash = await argon2.hash("ValidSecretPassword123!", {
        type: argon2.argon2id,
        memoryCost: 4096,
        timeCost: 2,
        parallelism: 1,
      });

      // Users for School A
      await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
      await prisma.user.createMany({
        data: [
          {
            id: principalAUserId,
            schoolId: schoolAId,
            email: "principal@alpha.test",
            passwordHash,
            firstName: "Principal",
            lastName: "Alpha",
            isActive: true,
            isTwoFactorEnabled: false,
          },
          {
            id: teacherAUserId,
            schoolId: schoolAId,
            email: "teacher@alpha.test",
            passwordHash,
            firstName: "Teacher",
            lastName: "Alpha",
            isActive: true,
            isTwoFactorEnabled: false,
          },
          {
            id: studentAUserId,
            schoolId: schoolAId,
            email: "student@alpha.test",
            passwordHash,
            firstName: "Student",
            lastName: "Alpha",
            isActive: true,
            isTwoFactorEnabled: false,
          },
        ],
      });

      const principalRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });
      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      const studentRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "student" },
      });

      await prisma.userRole.createMany({
        data: [
          { schoolId: schoolAId, userId: principalAUserId, roleId: principalRoleA!.id },
          { schoolId: schoolAId, userId: teacherAUserId, roleId: teacherRoleA!.id },
          { schoolId: schoolAId, userId: studentAUserId, roleId: studentRoleA!.id },
        ],
      });

      const sessP = await tokenService.createAccessToken({
        userId: principalAUserId,
        schoolId: schoolAId,
        sessionId: `sess-p-${Date.now()}`,
      });
      principalAToken = sessP.token;

      const sessT = await tokenService.createAccessToken({
        userId: teacherAUserId,
        schoolId: schoolAId,
        sessionId: `sess-t-${Date.now()}`,
      });
      teacherAToken = sessT.token;

      const sessS = await tokenService.createAccessToken({
        userId: studentAUserId,
        schoolId: schoolAId,
        sessionId: `sess-s-${Date.now()}`,
      });
      studentAToken = sessS.token;
    }

    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    if (dbAvailable) {
      // Real 2FA enrolment for principalA (no bypass flag)
      const setupRes = await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/setup")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({})
        .expect(200);
      const code = totpService.generateCode(setupRes.body.secret);
      await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/enable")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ code })
        .expect(200);
    }
  });

  afterAll(async () => {
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
  });

  describe("Platform Admin Invites Principal (POST /api/v1/platform/schools/:id/invites)", () => {
    it("should reject invite request if actor lacks platform.invite.create permission", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Tenant principal attempting to call platform route
      const res = await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          email: "newprincipal@alpha.test",
          firstName: "New",
          lastName: "Principal",
        });

      expect([401, 403]).toContain(res.status);
    });

    it("should successfully create principal invitation with 7-day expiry and send compound token link", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .set("X-Forwarded-For", "198.51.100.101")
        .send({
          email: "invited-principal@alpha.test",
          firstName: "Invited",
          lastName: "Principal",
        })
        .expect(201);

      expect(res.body.message).toBe("If eligible, an invitation has been dispatched.");
      expect(Object.keys(res.body).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(capturedPrincipalCompoundToken).toBeDefined();
      expect(capturedPrincipalCompoundToken).toContain(`${schoolAId}.`);

      // Verify DB entry under RLS
      const invite = await prisma.schoolInvite.findFirst({
        where: { schoolId: schoolAId, email: "invited-principal@alpha.test" },
      });
      expect(invite).not.toBeNull();
      expect(invite?.usedAt).toBeNull();
      expect(invite?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);

      // Verify audit log has real actorUserId and personal fields sanitized to "[CHANGED]"
      const auditLog = await prisma.platformAuditLog.findFirst({
        where: { resourceId: invite!.id, action: "PLATFORM_SCHOOL_INVITE_CREATE" },
      });
      expect(auditLog).not.toBeNull();
      expect(auditLog?.actorUserId).toBe(platformAdminUserId);
      const payload = auditLog?.payload as any;
      expect(payload?.email).toBe("[CHANGED]");
      expect(payload?.firstName).toBe("[CHANGED]");
      expect(payload?.lastName).toBe("[CHANGED]");
    });

    it("POST /api/v1/platform/schools/:id/invites: returns identical shape and message for existing user vs new invite and rejects invalid body with VALIDATION_ERROR", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const freshEmail = `principal-parity-${Date.now().toString().slice(-5)}@alpha.test`;
      const newRes = await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ email: freshEmail, firstName: "Parity", lastName: "One" })
        .expect(201);

      const existingEmail = `existing-principal-${Date.now().toString().slice(-5)}@alpha.test`;
      await prisma.user.create({
        data: {
          id: uuidv7(),
          schoolId: schoolAId,
          email: existingEmail,
          firstName: "Existing",
          lastName: "Principal",
          isActive: true,
        },
      });

      const existingRes = await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ email: existingEmail, firstName: "Parity", lastName: "Two" })
        .expect(201);

      expect(Object.keys(newRes.body).sort()).toEqual(Object.keys(existingRes.body).sort());
      expect(Object.keys(existingRes.body).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(existingRes.body.message).toBe(newRes.body.message);
      expect(existingRes.body.message).toBe("If eligible, an invitation has been dispatched.");

      const invalidRes = await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .send({ email: "not-an-email" })
        .expect(400);
      expect(invalidRes.body.code).toBe("VALIDATION_ERROR");
      expect(invalidRes.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "email", reason: expect.any(String) }),
        ]),
      );
    });
  });

  describe("Principal Invites Staff (POST /api/v1/identity/invites)", () => {
    it("should reject invite request if target role is principal (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          email: "subprincipal@alpha.test",
          firstName: "Sub",
          lastName: "Principal",
          roleId: principalRole!.id,
        })
        .expect(403);

      expect(res.body.message ?? res.body.detail).toMatch(/cannot be issued for principal/i);
    });

    it("should reject invite request if target role is student (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const studentRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "student" },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          email: "newstudent@alpha.test",
          firstName: "New",
          lastName: "Student",
          roleId: studentRole!.id,
        })
        .expect(403);

      expect(res.body.message ?? res.body.detail).toMatch(/cannot be issued for student/i);
    });

    it("should reject invite request if target role is parent (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const parentRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "parent" },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          email: "newparent@alpha.test",
          firstName: "New",
          lastName: "Parent",
          roleId: parentRole!.id,
        })
        .expect(403);

      expect(res.body.message ?? res.body.detail).toMatch(/cannot be issued for parent/i);
    });

    it("should enforce anti-escalation when caller lacks permissions of target role (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Teacher lacks finance.fee.manage held by accountant
      const accountantRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "accountant" },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${teacherAToken}`)
        .send({
          email: "accountant@alpha.test",
          firstName: "Finance",
          lastName: "Officer",
          roleId: accountantRole!.id,
        });

      expect([401, 403]).toContain(res.status);
    });

    it("should successfully invite staff member (teacher) and sanitize audit log", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const teacherRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Forwarded-For", "198.51.100.102")
        .send({
          email: "new-teacher@alpha.test",
          firstName: "Jane",
          lastName: "Doe",
          roleId: teacherRole!.id,
        })
        .expect(201);

      expect(res.body.message).toBe("If eligible, an invitation has been dispatched.");
      expect(Object.keys(res.body).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(capturedTeacherCompoundToken).toBeDefined();
      expect(capturedTeacherCompoundToken).toContain(`${schoolAId}.`);

      // Verify audit log
      const auditLog = await prisma.auditLog.findFirst({
        where: { schoolId: schoolAId, action: "TENANCY.INVITE_CREATE" },
        orderBy: { createdAt: "desc" },
      });
      expect(auditLog).not.toBeNull();
      const payload = auditLog?.payload as any;
      expect(payload?.email).toBe("[CHANGED]");
      expect(payload?.firstName).toBe("[CHANGED]");
      expect(payload?.lastName).toBe("[CHANGED]");
    });
  });

  describe("Join Invite Acceptance Flow (POST /api/v1/auth/invites/join)", () => {
    it("should accept principal invite, require 2FA, issue 2fa_setup_pending token, and NO refresh cookie", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.103")
        .send({
          token: capturedPrincipalCompoundToken,
          password: "StrongSecurePassword123!",
        })
        .expect(200);

      // Principal is a 2FA-required role
      expect(res.body.requires2Fa).toBe(true);
      expect(res.body.temporaryToken).toBeDefined();
      expect(res.headers["set-cookie"]).toBeUndefined();

      // Verify token scope is 2fa_setup_pending
      const decoded = await tokenService.verifyAccessToken(res.body.temporaryToken);
      expect((decoded as any).scope).toBe("2fa_setup_pending");
    });

    it("should reject replaying an already consumed invite token (400)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.104")
        .send({
          token: capturedPrincipalCompoundToken,
          password: "AnotherPassword123!",
        })
        .expect(400);

      expect(res.body.detail ?? res.body.message).toMatch(/Invalid or expired/i);
    });

    it("should accept teacher invite, not require 2FA, and issue full session with cookie", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.105")
        .send({
          token: capturedTeacherCompoundToken,
          password: "TeacherStrongPassword123!",
        })
        .expect(200);

      // Teacher role does NOT require 2FA
      expect(res.body.accessToken).toBeDefined();
      expect(res.headers["set-cookie"]).toBeDefined();
    });

    it("should reject cross-tenant tampered compound token (400)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Substitute School A prefix with School B prefix
      const parts = capturedTeacherCompoundToken.split(".");
      const tamperedToken = `${schoolBId}.${parts[1]}`;

      const res = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.106")
        .send({
          token: tamperedToken,
          password: "NewPassword123!",
        })
        .expect(400);

      expect(res.body.detail ?? res.body.message).toMatch(/Invalid or expired/i);
    });

    it("should reject expired invite token (400)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      const rawToken = tokenService.generateLifecycleToken();
      const tokenHash = tokenService.hashToken(rawToken);
      const expiredCompoundToken = tokenService.buildCompoundLifecycleToken(schoolAId, rawToken);

      await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
      await prisma.schoolInvite.create({
        data: {
          schoolId: schoolAId,
          roleId: teacherRoleA!.id,
          email: "expired-teacher@alpha.test",
          tokenHash,
          invitedByUserId: principalAUserId,
          expiresAt: new Date(Date.now() - 60 * 1000),
        },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.110")
        .send({
          token: expiredCompoundToken,
          password: "ValidStrongPassword123!",
        })
        .expect(400);

      expect(res.body.detail ?? res.body.message).toMatch(/Invalid or expired/i);
    });

    it("should enforce password policy on join (reject short/weak password with 400)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.111")
        .send({
          token: `${schoolAId}.abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890`,
          password: "short",
        })
        .expect(400);

      expect(res.body.detail ?? res.body.message).toBeDefined();
    });

    it("should return generic response when email already exists on platform and staff invite routes", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Platform invite for already-existing principal email in School A
      const platRes = await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${platformAdminToken}`)
        .set("X-Forwarded-For", "198.51.100.112")
        .send({
          email: "principal@alpha.test",
          firstName: "Existing",
          lastName: "Principal",
        })
        .expect(201);
      expect(platRes.body.message).toMatch(/If eligible, an invitation has been dispatched/i);

      // Principal invite for already-existing teacher email in School A
      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      const staffRes = await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Forwarded-For", "198.51.100.113")
        .send({
          email: "teacher@alpha.test",
          roleId: teacherRoleA!.id,
        })
        .expect(201);
      expect(staffRes.body.message).toMatch(/If eligible, an invitation has been dispatched/i);
    });

    it("should enforce attempt cap and rate limit on POST /api/v1/auth/invites/join (429)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const rateLimitIp = "198.51.100.250";
      const dummyToken = `${schoolAId}.0000000000000000000000000000000000000000000000000000000000000000`;

      for (let i = 0; i < 10; i++) {
        await request(app.getHttpServer())
          .post("/api/v1/auth/invites/join")
          .set("X-Forwarded-For", rateLimitIp)
          .send({
            token: dummyToken,
            password: "ValidStrongPassword123!",
          })
          .expect(400);
      }

      const res429 = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", rateLimitIp)
        .send({
          token: dummyToken,
          password: "ValidStrongPassword123!",
        })
        .expect(429);

      expect(res429.body.detail ?? res429.body.message).toMatch(/Rate limit exceeded/i);
    });

    it("should accept accountant invite (2FA-required), restrict 2fa_setup_pending to setup/enable only, reject on other routes and refresh, and issue full session on enable2Fa", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const accountantRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "accountant" },
      });

      await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Forwarded-For", "198.51.100.114")
        .send({
          email: "new-accountant@alpha.test",
          roleId: accountantRoleA!.id,
          firstName: "New",
          lastName: "Accountant",
        })
        .expect(201);

      expect(capturedAccountantCompoundToken).toBeTruthy();

      // 1. Join returns 2fa_setup_pending token and NO refresh cookie
      const joinRes = await request(app.getHttpServer())
        .post("/api/v1/auth/invites/join")
        .set("X-Forwarded-For", "198.51.100.115")
        .send({
          token: capturedAccountantCompoundToken,
          password: "AccountantPassword123!",
        })
        .expect(200);

      expect(joinRes.body.requires2Fa).toBe(true);
      const setupPendingToken = joinRes.body.temporaryToken;
      expect(setupPendingToken).toBeDefined();
      expect(joinRes.headers["set-cookie"]).toBeUndefined();

      // 2. 2fa_setup_pending rejected (403) on other routes and rejected by refresh (401)
      await request(app.getHttpServer())
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${setupPendingToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${setupPendingToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .post("/api/v1/auth/logout-all")
        .set("Authorization", `Bearer ${setupPendingToken}`)
        .send({})
        .expect(403);

      const refreshRes = await request(app.getHttpServer())
        .post("/api/v1/auth/refresh")
        .send({ refreshToken: setupPendingToken });
      expect([400, 401]).toContain(refreshRes.status);
      expect(refreshRes.body.accessToken).toBeUndefined();

      // 3. Allowed on POST /api/v1/auth/2fa/setup
      const setupRes = await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/setup")
        .set("Authorization", `Bearer ${setupPendingToken}`)
        .send({})
        .expect(200);
      expect(setupRes.body.secret).toBeDefined();

      // 4. Allowed on POST /api/v1/auth/2fa/enable and issues full session + refresh cookie
      const code = totpService.generateCode(setupRes.body.secret);
      const enableRes = await request(app.getHttpServer())
        .post("/api/v1/auth/2fa/enable")
        .set("Authorization", `Bearer ${setupPendingToken}`)
        .send({ code })
        .expect(200);

      expect(enableRes.body.accessToken).toBeDefined();
      expect(enableRes.body.recoveryCodes).toBeDefined();
      expect(enableRes.headers["set-cookie"]).toBeDefined();
    });
  });

  describe("Invite Route Access Controls (Denied Roles & Cross-School)", () => {
    it("POST /api/v1/platform/schools/:id/invites: rejects tenant principal with 403", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      await request(app.getHttpServer())
        .post(`/api/v1/platform/schools/${schoolAId}/invites`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Forwarded-For", "198.51.100.116")
        .send({
          email: "blocked-principal@alpha.test",
        })
        .expect(403);
    });

    it("POST /api/v1/identity/invites: rejects student without tenancy.invite.create (403) and rejects other-school roleId (404)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });

      await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${studentAToken}`)
        .set("X-Forwarded-For", "198.51.100.117")
        .send({
          email: "student-attempt@alpha.test",
          roleId: teacherRoleA!.id,
        })
        .expect(403);

      // Other-school roleId
      await roleService.seedBuiltInRolesForSchool(schoolBId);
      const teacherRoleB = await prisma.role.findFirst({
        where: { schoolId: schoolBId, slug: "teacher" },
      });

      await request(app.getHttpServer())
        .post("/api/v1/identity/invites")
        .set("Authorization", `Bearer ${principalAToken}`)
        .set("X-Forwarded-For", "198.51.100.118")
        .send({
          email: "cross-school@alpha.test",
          roleId: teacherRoleB!.id,
        })
        .expect(404);
    });

    it("should roll back school_invites insert if audit_logs write fails inside createStaffInvite transaction", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });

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
                      if (args?.data?.action === "TENANCY.INVITE_CREATE") {
                        throw new Error("Simulated audit_logs write failure");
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
          .post("/api/v1/identity/invites")
          .set("Authorization", `Bearer ${principalAToken}`)
          .set("X-Forwarded-For", "198.51.100.119")
          .send({
            email: "rollback-audit@alpha.test",
            roleId: teacherRoleA!.id,
            firstName: "Rollback",
            lastName: "Test",
          })
          .expect(500);

        const persistedInvite = await prisma.schoolInvite.findFirst({
          where: { schoolId: schoolAId, email: "rollback-audit@alpha.test" },
        });
        expect(persistedInvite).toBeNull();
      } finally {
        withTenantSpy.mockRestore();
      }
    });
  });

  describe("Tenant Isolation on school_invites Table", () => {
    it("should strictly enforce tenant RLS: School B cannot query School A invites", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const appPrisma = new PrismaClient({
        datasources: { db: { url: appDbUrl } },
      });
      await appPrisma.$connect();

      try {
        // Query under School B tenant context on progresseye_app (NOBYPASSRLS)
        const schoolBInvites = await appPrisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_school_id', ${schoolBId}, true)`;
          return tx.schoolInvite.findMany({
            where: { schoolId: schoolAId },
          });
        });

        expect(schoolBInvites).toHaveLength(0);

        // Fail-closed verification: when app.current_school_id is unset
        const unsetContextInvites = await appPrisma.schoolInvite.findMany();
        expect(unsetContextInvites).toHaveLength(0);
      } finally {
        await appPrisma.$disconnect();
      }
    });
  });
});
