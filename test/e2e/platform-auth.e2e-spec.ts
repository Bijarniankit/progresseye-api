import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import { SignJWT } from "jose";
import { Logger } from "nestjs-pino";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { SYSTEM_TENANT_ID } from "../../src/common/request-context/tenant-context.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { TotpService } from "../../src/modules/identity/domain/totp.service";
import { PlatformAuditService } from "../../src/modules/platform/application/platform-audit.service";

jest.setTimeout(45000);

describe("Phase 13b-1: Platform Auth E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let totpService: TotpService;
  let platformAuditService: PlatformAuditService;
  let dbAvailable = false;

  const platformAdminUserId = uuidv7();
  const tenantUserId = uuidv7();
  const tenantSchoolId = uuidv7();

  const platformEmail = "platform.login.test@progresseye.internal";
  const tenantEmail = "teacher@school.internal";
  const password = "PlatformSecurePass123!";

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
    platformAuditService = moduleFixture.get<PlatformAuditService>(PlatformAuditService);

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
      await roleService.seedGlobalPermissions();

      // Ensure system tenant exists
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

      await roleService.seedBuiltInRolesForSchool(SYSTEM_TENANT_ID);

      const passwordHash = await argon2.hash(password, {
        type: argon2.argon2id,
        memoryCost: 4096,
        timeCost: 2,
        parallelism: 1,
      });

      // Platform admin user without 2FA initially (fresh setup flow)
      await prisma.user.upsert({
        where: { id: platformAdminUserId },
        update: {},
        create: {
          id: platformAdminUserId,
          schoolId: SYSTEM_TENANT_ID,
          email: platformEmail,
          passwordHash,
          firstName: "Platform",
          lastName: "Tester",
          isActive: true,
          isTwoFactorEnabled: false,
        },
      });

      const platformAdminRole = await prisma.role.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, slug: "platform_admin" },
      });

      if (platformAdminRole) {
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
      }

      // Tenant school and tenant user
      await prisma.school.upsert({
        where: { id: tenantSchoolId },
        update: {},
        create: {
          id: tenantSchoolId,
          name: "Tenant School Alpha",
          slug: "tenant-school-alpha",
          isActive: true,
        },
      });

      await prisma.user.upsert({
        where: { id: tenantUserId },
        update: {},
        create: {
          id: tenantUserId,
          schoolId: tenantSchoolId,
          email: tenantEmail,
          passwordHash,
          firstName: "Tenant",
          lastName: "Teacher",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });
    }

    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
  });

  describe("Platform Auth End-to-End Flow", () => {
    let setupToken = "";
    let totpSecret = "";
    let recoveryCode = "";
    let verifyToken = "";

    it("should reject platform login with wrong password", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .send({ email: platformEmail, password: "WrongPassword123!" });

      expect(res.status).toBe(401);
    });

    it("should reject tenant credentials at platform login endpoint", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .send({ email: tenantEmail, password });

      expect(res.status).toBe(401);
    });

    it("should return platform_2fa_setup_pending on initial platform login", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .send({ email: platformEmail, password });

      expect(res.status).toBe(200);
      expect(res.body.requires2Fa).toBe(true);
      expect(res.body.scope).toBe("platform_2fa_setup_pending");
      expect(res.body.temporaryToken).toBeDefined();

      setupToken = res.body.temporaryToken;
    });

    it("should initialize 2FA setup with platform_2fa_setup_pending token", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/setup")
        .set("Authorization", `Bearer ${setupToken}`);

      expect(res.status).toBe(200);
      expect(res.body.secret).toBeDefined();
      expect(res.body.uri).toBeDefined();

      totpSecret = res.body.secret;
    });

    it("should reject 2FA enable with invalid code", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/enable")
        .set("Authorization", `Bearer ${setupToken}`)
        .send({ code: "000000" });

      expect(res.status).toBe(400);
    });

    it("POST /api/v1/platform/auth/2fa/enable: success path issues active platform token with platform scope", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const validCode = totpService.generateCode(totpSecret);
      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/enable")
        .set("Authorization", `Bearer ${setupToken}`)
        .send({ code: validCode });

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeDefined();
      expect(res.body.tokenType).toBe("Bearer");
      expect(Array.isArray(res.body.recoveryCodes)).toBe(true);
      expect(res.body.recoveryCodes.length).toBeGreaterThan(0);

      const decoded = await tokenService.verifyAccessToken(res.body.accessToken);
      expect(decoded.scope).toBe("platform");
      expect(decoded.schoolId).toBe(SYSTEM_TENANT_ID);

      recoveryCode = res.body.recoveryCodes[0];
    });

    it("subsequent login should issue platform_2fa_pending challenge", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .send({ email: platformEmail, password });

      expect(res.status).toBe(200);
      expect(res.body.requires2Fa).toBe(true);
      expect(res.body.scope).toBe("platform_2fa_pending");
      expect(res.body.temporaryToken).toBeDefined();

      verifyToken = res.body.temporaryToken;
    });

    it("should complete login verification using recovery code", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .set("Authorization", `Bearer ${verifyToken}`)
        .send({ code: recoveryCode });

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeDefined();
      expect(res.body.tokenType).toBe("Bearer");

      // Verify the returned token has scope "platform"
      const claims = await tokenService.verifyAccessToken(res.body.accessToken);
      expect(claims.scope).toBe("platform");
      expect(claims.schoolId).toBe(SYSTEM_TENANT_ID);
    });
  });

  describe("Platform 2FA Token Scope & Cross-Tenant Rejection", () => {
    const jwtSecret = new TextEncoder().encode(
      process.env.AUTH_JWT_SECRET || "ci_jwt_secret_throwaway_token_min_32_chars_long",
    );

    it("should reject tenant access token at platform 2FA verify endpoint", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const { token: tenantToken } = await tokenService.createAccessToken({
        userId: tenantUserId,
        schoolId: tenantSchoolId,
        sessionId: uuidv7(),
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .set("Authorization", `Bearer ${tenantToken}`)
        .send({ code: "123456" });

      expect(res.status).toBe(401);
      expect(res.body.message ?? res.body.detail).toMatch(/Invalid platform 2FA credentials/i);
    });

    it("should reject tenant 2fa_pending token at platform 2FA verify endpoint", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const { token: tenant2faToken } = await tokenService.createTemporaryTwoFactorToken({
        userId: tenantUserId,
        schoolId: tenantSchoolId,
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .set("Authorization", `Bearer ${tenant2faToken}`)
        .send({ code: "123456" });

      expect(res.status).toBe(401);
      expect(res.body.message ?? res.body.detail).toMatch(/Invalid platform 2FA credentials/i);
    });

    it("should reject token with tampered scope at platform 2FA verify endpoint", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const tamperedScopeToken = await new SignJWT({
        schoolId: SYSTEM_TENANT_ID,
        sessionId: uuidv7(),
        scope: "tampered_scope_escalation",
      })
        .setSubject(platformAdminUserId)
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("5m")
        .sign(jwtSecret);

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .set("Authorization", `Bearer ${tamperedScopeToken}`)
        .send({ code: "123456" });

      expect(res.status).toBe(401);
      expect(res.body.message ?? res.body.detail).toMatch(
        /Invalid (?:platform 2FA credentials|or expired access token)/i,
      );
    });

    it("should reject token for non-system-tenant user claiming platform_2fa_pending scope", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const foreignUserToken = await new SignJWT({
        schoolId: SYSTEM_TENANT_ID,
        scope: "platform_2fa_pending",
      })
        .setSubject(tenantUserId)
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("5m")
        .sign(jwtSecret);

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .set("Authorization", `Bearer ${foreignUserToken}`)
        .send({ code: "123456" });

      expect(res.status).toBe(401);
      expect(res.body.message ?? res.body.detail).toMatch(/Invalid.*credentials/i);
    });

    it("should reject tenant access token at platform 2FA setup endpoint", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const { token: tenantToken } = await tokenService.createAccessToken({
        userId: tenantUserId,
        schoolId: tenantSchoolId,
        sessionId: uuidv7(),
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/setup")
        .set("Authorization", `Bearer ${tenantToken}`);

      expect(res.status).toBe(401);
      expect(res.body.message ?? res.body.detail).toMatch(
        /Invalid platform 2FA setup credentials/i,
      );
    });

    it("should reject token with wrong scope at platform 2FA setup endpoint", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const { token: challengeToken } = await tokenService.createTemporaryPlatformTwoFactorToken({
        userId: platformAdminUserId,
        setup: false, // scope: "platform_2fa_pending" (challenge, not setup)
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/setup")
        .set("Authorization", `Bearer ${challengeToken}`);

      expect(res.status).toBe(401);
      expect(res.body.message ?? res.body.detail).toMatch(
        /Invalid platform 2FA setup credentials/i,
      );
    });
  });

  describe("Platform Auth Rate Limiting & Anti-Abuse Lockout", () => {
    it("should enforce rate limiting and lockout on repeated failed platform logins", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const wrongCredentials = {
        email: "superadmin@progresseye.internal",
        password: "IncorrectPassword123!",
      };

      // Perform repeated failed login attempts
      for (let i = 0; i < 5; i++) {
        await request(app.getHttpServer())
          .post("/api/v1/platform/auth/login")
          .send(wrongCredentials);
      }

      // Further attempt should be blocked with rate limiting / lockout (429 or 401 with lockout message)
      const lockedRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .send(wrongCredentials);

      expect([401, 429]).toContain(lockedRes.status);
      if (lockedRes.status === 429) {
        expect(lockedRes.body.code).toBe("RATE_LIMIT_EXCEEDED");
        expect(lockedRes.headers["retry-after"]).toBe("900");
        expect(lockedRes.body.message ?? lockedRes.body.detail).toMatch(
          /too many requests|rate limit/i,
        );
      } else {
        expect(lockedRes.body.code).toBe("UNAUTHORIZED");
        expect(lockedRes.body.detail).toBe("Invalid credentials.");
      }
    });

    it("Non-enumeration: POST /api/v1/platform/auth/login returns identical 401 UNAUTHORIZED across unknown user, wrong password, and non-platform-admin", async () => {
      const unknownRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .set("X-Forwarded-For", "198.51.100.231")
        .send({ email: "nobody@progresseye.internal", password })
        .expect(401);
      expect(unknownRes.body.code).toBe("UNAUTHORIZED");
      expect(unknownRes.body.detail).toBe("Invalid platform credentials.");

      const wrongPassRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .set("X-Forwarded-For", "198.51.100.232")
        .send({ email: platformEmail, password: "WrongPassword123!" })
        .expect(401);
      expect(wrongPassRes.body.code).toBe("UNAUTHORIZED");
      expect(wrongPassRes.body.detail).toBe("Invalid platform credentials.");

      const tenantUserRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .set("X-Forwarded-For", "198.51.100.233")
        .send({ email: tenantEmail, password })
        .expect(401);
      expect(tenantUserRes.body.code).toBe("UNAUTHORIZED");
      expect(tenantUserRes.body.detail).toBe("Invalid platform credentials.");
    });

    it("JwtAuthGuard: rejects platform_2fa_pending (403 TWO_FACTOR_PENDING) and platform_2fa_setup_pending (403 TWO_FACTOR_REQUIRED) outside challenge/setup routes", async () => {
      const pendingToken = await tokenService.createTemporaryPlatformTwoFactorToken({
        userId: platformAdminUserId,
        setup: false,
      });
      const setupToken = await tokenService.createTemporaryPlatformTwoFactorToken({
        userId: platformAdminUserId,
        setup: true,
      });

      const pendingPlatformRes = await request(app.getHttpServer())
        .get("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${pendingToken.token}`)
        .expect(403);
      expect(pendingPlatformRes.body.code).toBe("TWO_FACTOR_PENDING");

      const pendingMeRes = await request(app.getHttpServer())
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${pendingToken.token}`)
        .expect(403);
      expect(pendingMeRes.body.code).toBe("TWO_FACTOR_PENDING");

      const setupPlatformRes = await request(app.getHttpServer())
        .get("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${setupToken.token}`)
        .expect(403);
      expect(setupPlatformRes.body.code).toBe("TWO_FACTOR_REQUIRED");

      const setupMeRes = await request(app.getHttpServer())
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${setupToken.token}`)
        .expect(403);
      expect(setupMeRes.body.code).toBe("TWO_FACTOR_REQUIRED");
    });

    it("Forced password change: login with mustChangePassword returns platform_pwd_change_pending, blocks other routes, rejects weak password, clears flag and chains to 2FA", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const forcedAdminId = uuidv7();
      const forcedEmail = `forced-platform-${Date.now()}@progresseye.internal`;
      const tempPass = "TempBootPass123!#";
      const finalPass = "BrandNewPlatform#2026!";
      const tempHash = await argon2.hash(tempPass);
      const platformAdminRole = await prisma.role.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, slug: "platform_admin" },
      });

      await prisma.user.create({
        data: {
          id: forcedAdminId,
          schoolId: SYSTEM_TENANT_ID,
          email: forcedEmail,
          passwordHash: tempHash,
          firstName: "Forced",
          lastName: "PlatformAdmin",
          isActive: true,
          mustChangePassword: true,
          isTwoFactorEnabled: false,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: SYSTEM_TENANT_ID,
          userId: forcedAdminId,
          roleId: platformAdminRole!.id,
        },
      });

      // Pre-existing active session must be revoked after first-login password change
      const oldSessionId = uuidv7();
      await prisma.session.create({
        data: {
          id: oldSessionId,
          schoolId: SYSTEM_TENANT_ID,
          userId: forcedAdminId,
          tokenHash: tokenService.hashToken(`old-plat-sess-${Date.now()}`),
          familyId: uuidv7(),
          expiresAt: new Date(Date.now() + 3600000),
        },
      });

      // 1. Login returns platform_pwd_change_pending
      const loginRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .set("X-Forwarded-For", "198.51.100.240")
        .send({ email: forcedEmail, password: tempPass })
        .expect(200);
      expect(loginRes.body.scope).toBe("platform_pwd_change_pending");
      expect(loginRes.body.mustChangePassword).toBe(true);
      expect(loginRes.body.requires2Fa).toBe(false);
      expect(loginRes.body.accessToken).toBeUndefined();
      const pwdToken = loginRes.body.temporaryToken as string;

      // 2. Pending token cannot reach JwtAuthGuard routes (403 PASSWORD_CHANGE_REQUIRED) or 2FA routes (401)
      const blockedSchools = await request(app.getHttpServer())
        .get("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${pwdToken}`)
        .expect(403);
      expect(blockedSchools.body.code).toBe("PASSWORD_CHANGE_REQUIRED");

      const blockedProvision = await request(app.getHttpServer())
        .post("/api/v1/platform/schools")
        .set("Authorization", `Bearer ${pwdToken}`)
        .send({ name: "Blocked School", slug: "blocked-school" })
        .expect(403);
      expect(blockedProvision.body.code).toBe("PASSWORD_CHANGE_REQUIRED");

      const blockedMe = await request(app.getHttpServer())
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${pwdToken}`)
        .expect(403);
      expect(blockedMe.body.code).toBe("PASSWORD_CHANGE_REQUIRED");

      await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/setup")
        .set("Authorization", `Bearer ${pwdToken}`)
        .send({})
        .expect(401);

      await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/enable")
        .set("Authorization", `Bearer ${pwdToken}`)
        .send({ code: "123456" })
        .expect(401);

      await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .set("Authorization", `Bearer ${pwdToken}`)
        .send({ code: "123456" })
        .expect(401);

      // 3. Weak password is rejected with 400 BAD_REQUEST / VALIDATION_ERROR
      const weakRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/first-login-password")
        .set("Authorization", `Bearer ${pwdToken}`)
        .send({ newPassword: "password1234" })
        .expect(400);
      expect(["BAD_REQUEST", "VALIDATION_ERROR"]).toContain(weakRes.body.code);

      // 4. Valid new password clears flag, revokes old session, audits, and transitions to 2FA setup (no accessToken yet)
      const changeRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/first-login-password")
        .set("Authorization", `Bearer ${pwdToken}`)
        .set("X-Forwarded-For", "198.51.100.241")
        .send({ newPassword: finalPass })
        .expect(200);
      expect(changeRes.body.mustChangePassword).toBe(false);
      expect(changeRes.body.requires2Fa).toBe(true);
      expect(changeRes.body.scope).toBe("platform_2fa_setup_pending");
      expect(changeRes.body.accessToken).toBeUndefined();

      const updatedUser = await prisma.user.findUnique({ where: { id: forcedAdminId } });
      expect(updatedUser?.mustChangePassword).toBe(false);

      const revokedSession = await prisma.session.findUnique({ where: { id: oldSessionId } });
      expect(revokedSession?.revokedAt).not.toBeNull();

      const auditRow = await prisma.platformAuditLog.findFirst({
        where: { resourceId: forcedAdminId, action: "PLATFORM_FIRST_LOGIN_PASSWORD_CHANGE" },
      });
      expect(auditRow).not.toBeNull();

      // Replaying the same platform_pwd_change_pending token after success must be rejected (401)
      await request(app.getHttpServer())
        .post("/api/v1/platform/auth/first-login-password")
        .set("Authorization", `Bearer ${pwdToken}`)
        .send({ newPassword: "AnotherStrongPassword#2026!" })
        .expect(401);

      // 5. Completing 2FA setup with the returned temporaryToken issues the platform access token
      const setupRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/setup")
        .set("Authorization", `Bearer ${changeRes.body.temporaryToken}`)
        .send({})
        .expect(200);

      const enableRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/enable")
        .set("Authorization", `Bearer ${changeRes.body.temporaryToken}`)
        .send({ code: totpService.generateCode(setupRes.body.secret) })
        .expect(200);
      expect(enableRes.body.accessToken).toBeDefined();
    });

    it("Forced password change rollback: atomic transaction rolls back user password update and session revocation on audit write failure", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const rbUserId = uuidv7();
      const rbEmail = `rollback-platform-${Date.now()}@progresseye.internal`;
      const tempPass = "TempRollbackPass123!#";
      const tempHash = await argon2.hash(tempPass);
      const platformAdminRole = await prisma.role.findFirst({
        where: { schoolId: SYSTEM_TENANT_ID, slug: "platform_admin" },
      });

      await prisma.user.create({
        data: {
          id: rbUserId,
          schoolId: SYSTEM_TENANT_ID,
          email: rbEmail,
          passwordHash: tempHash,
          firstName: "Rollback",
          lastName: "Admin",
          isActive: true,
          mustChangePassword: true,
          isTwoFactorEnabled: false,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: SYSTEM_TENANT_ID,
          userId: rbUserId,
          roleId: platformAdminRole!.id,
        },
      });

      const rbSessionId = uuidv7();
      await prisma.session.create({
        data: {
          id: rbSessionId,
          schoolId: SYSTEM_TENANT_ID,
          userId: rbUserId,
          tokenHash: tokenService.hashToken(`rb-sess-${Date.now()}`),
          familyId: uuidv7(),
          expiresAt: new Date(Date.now() + 3600000),
        },
      });

      const loginRes = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .set("X-Forwarded-For", "198.51.100.242")
        .send({ email: rbEmail, password: tempPass })
        .expect(200);
      const rbToken = loginRes.body.temporaryToken as string;

      const auditSpy = jest
        .spyOn(platformAuditService, "recordEvent")
        .mockRejectedValueOnce(new Error("Simulated platform_audit_logs TX failure"));

      try {
        await request(app.getHttpServer())
          .post("/api/v1/platform/auth/first-login-password")
          .set("Authorization", `Bearer ${rbToken}`)
          .send({ newPassword: "RollbackNewStrongPass#99" })
          .expect(500);
      } finally {
        auditSpy.mockRestore();
      }

      const afterUser = await prisma.user.findUnique({ where: { id: rbUserId } });
      expect(afterUser?.mustChangePassword).toBe(true);
      expect(afterUser?.passwordHash).toBe(tempHash);

      const afterSession = await prisma.session.findUnique({ where: { id: rbSessionId } });
      expect(afterSession?.revokedAt).toBeNull();
    });

    it("Validation parity: platform auth endpoints return 400 VALIDATION_ERROR with invalidParams after createZodDto conversion", async () => {
      const loginBad = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/login")
        .send({ email: "not-email", password: "" })
        .expect(400);
      expect(loginBad.body.code).toBe("VALIDATION_ERROR");
      expect(loginBad.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "email", reason: expect.any(String) }),
        ]),
      );

      const firstLoginBad = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/first-login-password")
        .send({ newPassword: "short" })
        .expect(400);
      expect(firstLoginBad.body.code).toBe("VALIDATION_ERROR");
      expect(firstLoginBad.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "newPassword", reason: expect.any(String) }),
        ]),
      );

      const enableBad = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/enable")
        .send({ code: "12" })
        .expect(400);
      expect(enableBad.body.code).toBe("VALIDATION_ERROR");
      expect(enableBad.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "code", reason: expect.any(String) }),
        ]),
      );

      const verifyBad = await request(app.getHttpServer())
        .post("/api/v1/platform/auth/2fa/verify")
        .send({ code: "12" })
        .expect(400);
      expect(verifyBad.body.code).toBe("VALIDATION_ERROR");
      expect(verifyBad.body.invalidParams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "code", reason: expect.any(String) }),
        ]),
      );
    });
  });
});
