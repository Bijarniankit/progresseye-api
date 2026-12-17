import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as argon2 from "argon2";
import { Logger } from "nestjs-pino";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { TotpService } from "../../src/modules/identity/domain/totp.service";

jest.setTimeout(45000);

describe("Phase 13a: Authorization & Role Designer E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let totpService: TotpService;
  let redisService: RedisService;
  let dbAvailable = false;
  const capturedLogs: string[] = [];

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const teacherAId = uuidv7();
  const studentAId = uuidv7();
  const principalBId = uuidv7();

  let principalAToken: string;
  let teacherAToken: string;
  let studentAToken: string;
  let principalBToken: string;

  const rawPassword = "Password12345!";

  beforeAll(async () => {
    (globalThis as unknown as { __PINO_TEST_STREAM__: Writable }).__PINO_TEST_STREAM__ =
      new Writable({
        write(chunk, _enc, cb) {
          capturedLogs.push(chunk.toString());
          cb();
        },
      });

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

      // Clean tables
      await prisma
        .$executeRawUnsafe(
          `TRUNCATE TABLE organizations, schools, users, sessions, roles, user_roles, audit_logs, role_permissions CASCADE;`,
        )
        .catch(() => {});

      const passwordHash = await argon2.hash(rawPassword, {
        type: argon2.argon2id,
        memoryCost: 4096,
        timeCost: 2,
        parallelism: 1,
      });

      // Seed global catalog
      await roleService.seedGlobalPermissions();

      // Seed School A and School B
      await prisma.school.createMany({
        data: [
          { id: schoolAId, name: "School Alpha", slug: "school-alpha", isActive: true },
          { id: schoolBId, name: "School Beta", slug: "school-beta", isActive: true },
        ],
      });

      // Seed built-in roles for School A and School B
      await roleService.seedBuiltInRolesForSchool(schoolAId);
      await roleService.seedBuiltInRolesForSchool(schoolBId);

      // Seed users in School A
      await prisma.user.createMany({
        data: [
          {
            id: principalAId,
            schoolId: schoolAId,
            email: "principal@alpha.com",
            firstName: "Principal",
            lastName: "Alpha",
            passwordHash,
            isActive: true,
          },
          {
            id: teacherAId,
            schoolId: schoolAId,
            email: "teacher@alpha.com",
            firstName: "Teacher",
            lastName: "Alpha",
            passwordHash,
            isActive: true,
          },
          {
            id: studentAId,
            schoolId: schoolAId,
            email: "student@alpha.com",
            firstName: "Student",
            lastName: "Alpha",
            passwordHash,
            isActive: true,
          },
          // User in School B
          {
            id: principalBId,
            schoolId: schoolBId,
            email: "principal@beta.com",
            firstName: "Principal",
            lastName: "Beta",
            passwordHash,
            isActive: true,
          },
        ],
      });

      // Assign built-in principal role to principalA
      const principalRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });
      if (principalRoleA) {
        await prisma.userRole.create({
          data: { schoolId: schoolAId, userId: principalAId, roleId: principalRoleA.id },
        });
      }

      // Assign built-in teacher role to teacherA
      const teacherRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });
      if (teacherRoleA) {
        await prisma.userRole.create({
          data: { schoolId: schoolAId, userId: teacherAId, roleId: teacherRoleA.id },
        });
      }

      // Assign built-in principal role to principalB
      const principalRoleB = await prisma.role.findFirst({
        where: { schoolId: schoolBId, slug: "principal" },
      });
      if (principalRoleB) {
        await prisma.userRole.create({
          data: { schoolId: schoolBId, userId: principalBId, roleId: principalRoleB.id },
        });
      }

      // Assign built-in student role to studentA
      const studentRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "student" },
      });
      if (studentRoleA) {
        await prisma.userRole.create({
          data: { schoolId: schoolAId, userId: studentAId, roleId: studentRoleA.id },
        });
      }

      // Generate access tokens
      const sessA = await tokenService.createAccessToken({
        userId: principalAId,
        schoolId: schoolAId,
        sessionId: "sess-p-a",
      });
      principalAToken = sessA.token;

      const sessT = await tokenService.createAccessToken({
        userId: teacherAId,
        schoolId: schoolAId,
        sessionId: "sess-t-a",
      });
      teacherAToken = sessT.token;

      const sessS = await tokenService.createAccessToken({
        userId: studentAId,
        schoolId: schoolAId,
        sessionId: "sess-s-a",
      });
      studentAToken = sessS.token;

      const sessB = await tokenService.createAccessToken({
        userId: principalBId,
        schoolId: schoolBId,
        sessionId: "sess-p-b",
      });
      principalBToken = sessB.token;
    }

    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    if (dbAvailable) {
      // Real 2FA enrolment for principalA and principalB (no bypass flag)
      for (const pToken of [principalAToken, principalBToken]) {
        const setupRes = await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/setup")
          .set("Authorization", `Bearer ${pToken}`)
          .send({})
          .expect(200);
        const code = totpService.generateCode(setupRes.body.secret);
        await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/enable")
          .set("Authorization", `Bearer ${pToken}`)
          .send({ code })
          .expect(200);
      }
    }
  });

  afterAll(async () => {
    delete (globalThis as unknown as { __PINO_TEST_STREAM__?: Writable }).__PINO_TEST_STREAM__;
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
  });

  describe("Role Designer Endpoints", () => {
    let createdRoleId = "";

    it("GET /api/v1/identity/permissions: lists all global permissions for authorized admin", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/permissions")
        .set("Authorization", `Bearer ${principalAToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBeGreaterThan(20);
      expect(res.body.some((p: any) => p.code === "identity.role.create")).toBe(true);
    });

    it("GET /api/v1/identity/roles: lists all 12 built-in roles for the school", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(12);
      expect(res.body.some((r: any) => r.slug === "principal" && r.isSystem === true)).toBe(true);
      expect(res.body.some((r: any) => r.slug === "platform_admin")).toBe(false);
    });

    it("Idempotent Built-in Role Seeding: re-seeding built-in roles under real tenant context is idempotent", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const rolesBefore = await prisma.role.count({
        where: { schoolId: schoolAId, isSystem: true },
      });
      expect(rolesBefore).toBe(12);

      // Re-seed built-in roles for school A a second time
      await roleService.seedBuiltInRolesForSchool(schoolAId);

      const rolesAfterSecondSeed = await prisma.role.count({
        where: { schoolId: schoolAId, isSystem: true },
      });
      expect(rolesAfterSecondSeed).toBe(12);

      // Re-seed a third time to strictly guarantee repeatability
      await roleService.seedBuiltInRolesForSchool(schoolAId);

      const rolesAfterThirdSeed = await prisma.role.count({
        where: { schoolId: schoolAId, isSystem: true },
      });
      expect(rolesAfterThirdSeed).toBe(12);

      // Verify all 12 built-in role slugs exist and have assigned permissions
      const seededRoles = await prisma.role.findMany({
        where: { schoolId: schoolAId, isSystem: true },
        include: { rolePermissions: true },
      });
      expect(seededRoles).toHaveLength(12);
      for (const r of seededRoles) {
        expect(r.rolePermissions.length).toBeGreaterThan(0);
      }
    });

    it("POST /api/v1/identity/roles: creates a custom role with valid permissions", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Library Assistant",
          slug: "library-assistant",
          description: "Assistant managing book checkout",
          permissionCodes: ["documents.record.read", "documents.record.write"],
        });

      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body.name).toBe("Library Assistant");
      expect(res.body.isSystem).toBe(false);
      createdRoleId = res.body.id;
    });

    it("GET /api/v1/identity/roles/:id: retrieves details of the created custom role", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${createdRoleId}`)
        .set("Authorization", `Bearer ${principalAToken}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(createdRoleId);
      expect(res.body.permissions).toEqual(
        expect.arrayContaining(["documents.record.read", "documents.record.write"]),
      );
    });

    it("POST /api/v1/identity/roles/:id/clone: clones an existing role into a new custom role", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post(`/api/v1/identity/roles/${createdRoleId}/clone`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Cloned Library Assistant",
          slug: "library-assistant-cloned",
          description: "Cloned role",
        });

      expect(res.status).toBe(201);
      expect(res.body.name).toBe("Cloned Library Assistant");
      expect(res.body.slug).toBe("library-assistant-cloned");
    });

    it("PUT /api/v1/identity/roles/:id: updates a custom role", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .put(`/api/v1/identity/roles/${createdRoleId}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Senior Library Assistant",
          description: "Updated description",
        });

      expect(res.status).toBe(200);
      expect(res.body.name).toBe("Senior Library Assistant");
    });

    it("POST /api/v1/identity/roles/assign and unassign: manages user role assignment", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Assign custom role to student
      const assignRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/assign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          userId: studentAId,
          roleId: createdRoleId,
        });

      expect(assignRes.status).toBe(200);
      expect(assignRes.body.success).toBe(true);

      // Unassign custom role from student
      const unassignRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          userId: studentAId,
          roleId: createdRoleId,
        });

      expect(unassignRes.status).toBe(200);
      expect(unassignRes.body.success).toBe(true);
    });

    it("DELETE /api/v1/identity/roles/:id: deletes a custom role", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .delete(`/api/v1/identity/roles/${createdRoleId}`)
        .set("Authorization", `Bearer ${principalAToken}`);

      expect(res.status).toBe(204);
    });

    it("GET /api/v1/identity/users/me/effective-permissions: returns active permissions and role slugs", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/users/me/effective-permissions")
        .set("Authorization", `Bearer ${principalAToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.permissions)).toBe(true);
      expect(res.body.roles).toContain("principal");
    });

    it("GET /api/v1/identity/users/me/effective-permissions: accessible to student without role-management permissions (@Authenticated)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/users/me/effective-permissions")
        .set("Authorization", `Bearer ${studentAToken}`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.permissions)).toBe(true);
      expect(res.body.roles).toContain("student");
    });
  });

  describe("RBAC Route Access Control Suite (Denied Role and Other-School)", () => {
    let dummyRoleBId = "";

    beforeAll(async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      const roleB = await prisma.role.findFirst({
        where: { schoolId: schoolBId, slug: "teacher" },
      });
      if (roleB) dummyRoleBId = roleB.id;
    });

    it("GET /api/v1/identity/permissions: denied to student without identity.role.read (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/permissions")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(res.status).toBe(403);
    });

    it("GET /api/v1/identity/roles: denied to student without identity.role.read (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      const res = await request(app.getHttpServer())
        .get("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(res.status).toBe(403);
    });

    it("POST /api/v1/identity/roles: denied to student without identity.role.create (403)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({ name: "Student Custom Role", slug: "student-custom" });
      expect(res.status).toBe(403);
    });

    it("GET /api/v1/identity/roles/:id: denied to student (403) and other-school returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      // Denied role
      const principalRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });
      const deniedRes = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${principalRoleA!.id}`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(deniedRes.status).toBe(403);

      // Other school
      const otherRes = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${dummyRoleBId}`)
        .set("Authorization", `Bearer ${principalAToken}`);
      expect(otherRes.status).toBe(404);
    });

    it("PUT /api/v1/identity/roles/:id: denied to student (403) and other-school returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      // Denied role
      const deniedRes = await request(app.getHttpServer())
        .put(`/api/v1/identity/roles/${dummyRoleBId}`)
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({ name: "Hacked" });
      expect(deniedRes.status).toBe(403);

      // Other school
      const otherRes = await request(app.getHttpServer())
        .put(`/api/v1/identity/roles/${dummyRoleBId}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ name: "Hacked" });
      expect(otherRes.status).toBe(404);
    });

    it("DELETE /api/v1/identity/roles/:id: denied to student (403) and other-school returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      // Denied role
      const deniedRes = await request(app.getHttpServer())
        .delete(`/api/v1/identity/roles/${dummyRoleBId}`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(deniedRes.status).toBe(403);

      // Other school
      const otherRes = await request(app.getHttpServer())
        .delete(`/api/v1/identity/roles/${dummyRoleBId}`)
        .set("Authorization", `Bearer ${principalAToken}`);
      expect(otherRes.status).toBe(404);
    });

    it("POST /api/v1/identity/roles/:id/clone: denied to student (403) and other-school returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      // Denied role
      const deniedRes = await request(app.getHttpServer())
        .post(`/api/v1/identity/roles/${dummyRoleBId}/clone`)
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({ name: "Clone", slug: "clone-slug" });
      expect(deniedRes.status).toBe(403);

      // Other school
      const otherRes = await request(app.getHttpServer())
        .post(`/api/v1/identity/roles/${dummyRoleBId}/clone`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ name: "Clone", slug: "clone-slug" });
      expect(otherRes.status).toBe(404);
    });

    it("POST /api/v1/identity/roles/assign: denied to student (403) and other-school role/user returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      // Denied role
      const deniedRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/assign")
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({ userId: teacherAId, roleId: dummyRoleBId });
      expect(deniedRes.status).toBe(403);

      // Other school role
      const otherRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/assign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ userId: teacherAId, roleId: dummyRoleBId });
      expect(otherRes.status).toBe(404);
    });

    it("POST /api/v1/identity/roles/unassign: denied to student (403) and other-school role returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }
      // Denied role
      const deniedRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({ userId: teacherAId, roleId: dummyRoleBId });
      expect(deniedRes.status).toBe(403);

      // Other school role
      const otherRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ userId: teacherAId, roleId: dummyRoleBId });
      expect(otherRes.status).toBe(404);
    });

    it("POST /api/v1/identity/users/:id/deactivate: allowed for principal, denied to student (403), and other-school user returns 404", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Denied to student (403)
      const deniedRes = await request(app.getHttpServer())
        .post(`/api/v1/identity/users/${teacherAId}/deactivate`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(deniedRes.status).toBe(403);

      // 2. Cross-tenant: School A principal cannot deactivate School B user (404)
      const otherRes = await request(app.getHttpServer())
        .post(`/api/v1/identity/users/${principalBId}/deactivate`)
        .set("Authorization", `Bearer ${principalAToken}`);
      expect(otherRes.status).toBe(404);

      // 3. Allowed: School A principal can deactivate a non-admin user in School A
      const tempUser = await prisma.user.create({
        data: {
          id: uuidv7(),
          schoolId: schoolAId,
          email: `deact-${Date.now()}@alpha.com`,
          firstName: "Deact",
          lastName: "Target",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });

      const allowedRes = await request(app.getHttpServer())
        .post(`/api/v1/identity/users/${tempUser.id}/deactivate`)
        .set("Authorization", `Bearer ${principalAToken}`);
      expect(allowedRes.status).toBe(200);
      expect(allowedRes.body.success).toBe(true);

      const updatedUser = await prisma.user.findUnique({ where: { id: tempUser.id } });
      expect(updatedUser?.isActive).toBe(false);
    });
  });

  describe("Attack & Security Verification", () => {
    it("Privilege Escalation: teacher cannot create role with unheld permissions (e.g. finance.invoice.create)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${teacherAToken}`)
        .send({
          name: "Escalated Finance Role",
          slug: "escalated-finance",
          permissionCodes: ["finance.invoice.create"],
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN_INSUFFICIENT_PERMISSIONS");
      expect(res.body.detail ?? res.body.message).toMatch(
        /Privilege escalation|missing required permission/,
      );
    });

    it("Privilege Escalation Prevention (Service Path): actor with identity.role.create receives 403 PRIVILEGE_ESCALATION_PREVENTED with blockedPermissions", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const roleCreatorUserId = uuidv7();
      const roleCreatorRole = await prisma.role.create({
        data: {
          schoolId: schoolAId,
          name: "Limited Role Creator",
          slug: `limited-creator-${uuidv7().slice(0, 8)}`,
          isSystem: false,
        },
      });
      const createPerm = await prisma.permission.findFirst({
        where: { code: "identity.role.create" },
      });
      await prisma.rolePermission.create({
        data: {
          schoolId: schoolAId,
          roleId: roleCreatorRole.id,
          permissionId: createPerm!.id,
        },
      });
      await prisma.user.create({
        data: {
          id: roleCreatorUserId,
          schoolId: schoolAId,
          email: `creator-${uuidv7().slice(0, 8)}@schoola.edu`,
          firstName: "Limited",
          lastName: "Creator",
          passwordHash: await argon2.hash(rawPassword),
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: schoolAId,
          userId: roleCreatorUserId,
          roleId: roleCreatorRole.id,
        },
      });

      const sess = await tokenService.createAccessToken({
        userId: roleCreatorUserId,
        schoolId: schoolAId,
        sessionId: uuidv7(),
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${sess.token}`)
        .send({
          name: "Escalated Role",
          slug: `escalated-${uuidv7().slice(0, 8)}`,
          permissionCodes: [
            "finance.invoice.create",
            "finance.invoice.create",
            "invented.fake.permission",
            "identity.role.delete",
          ],
        })
        .expect(403);

      expect(res.body.code).toBe("PRIVILEGE_ESCALATION_PREVENTED");
      expect(res.body.blockedPermissions).toEqual([
        "finance.invoice.create",
        "identity.role.delete",
      ]);
      expect(res.body.blockedPermissions).not.toContain("invented.fake.permission");
    });

    it("Platform Permission Isolation: tenant admin cannot create role with platform.* permissions", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Malicious Platform Role",
          slug: "malicious-platform",
          permissionCodes: ["platform.school.create"],
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("PLATFORM_PERMISSION_FORBIDDEN");
      expect(res.body.detail ?? res.body.message).toMatch(
        /Platform permissions .* cannot be assigned to tenant roles/,
      );
    });

    it("Self-Assignment Prevention: actor cannot assign roles to themselves", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const teacherRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });

      const res = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/assign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          userId: principalAId, // Self
          roleId: teacherRole!.id,
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("CANNOT_SELF_ASSIGN_ROLE");
      expect(res.body.detail ?? res.body.message).toMatch(/cannot assign roles to yourself/);
    });

    it("Self-Role Modification Prevention: actor cannot modify their own assigned role", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      const res = await request(app.getHttpServer())
        .put(`/api/v1/identity/roles/${principalRole!.id}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Compromised Principal",
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("SYSTEM_ROLE_IMMUTABLE");
    });

    it("Self-Role Modification Prevention (Custom Role): actor cannot modify their own assigned custom role (403 PRIVILEGE_ESCALATION_PREVENTED)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const customSelfUserId = uuidv7();
      const customSelfRole = await prisma.role.create({
        data: {
          schoolId: schoolAId,
          name: "Self-Assigned Custom Editor",
          slug: `self-custom-editor-${uuidv7().slice(0, 8)}`,
          isSystem: false,
        },
      });
      const updatePerm = await prisma.permission.findFirst({
        where: { code: "identity.role.update" },
      });
      await prisma.rolePermission.create({
        data: {
          schoolId: schoolAId,
          roleId: customSelfRole.id,
          permissionId: updatePerm!.id,
        },
      });
      await prisma.user.create({
        data: {
          id: customSelfUserId,
          schoolId: schoolAId,
          email: `selfedit-${uuidv7().slice(0, 8)}@schoola.edu`,
          firstName: "Self",
          lastName: "Editor",
          passwordHash: await argon2.hash(rawPassword),
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: schoolAId,
          userId: customSelfUserId,
          roleId: customSelfRole.id,
        },
      });

      const sess = await tokenService.createAccessToken({
        userId: customSelfUserId,
        schoolId: schoolAId,
        sessionId: uuidv7(),
      });

      const res = await request(app.getHttpServer())
        .put(`/api/v1/identity/roles/${customSelfRole.id}`)
        .set("Authorization", `Bearer ${sess.token}`)
        .send({
          name: "Renamed Self Custom Role",
        });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("PRIVILEGE_ESCALATION_PREVENTED");
    });

    it("System Role Immutability: built-in system roles cannot be deleted or renamed", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const teacherRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });

      const res = await request(app.getHttpServer())
        .delete(`/api/v1/identity/roles/${teacherRole!.id}`)
        .set("Authorization", `Bearer ${principalAToken}`);

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("SYSTEM_ROLE_IMMUTABLE");
      expect(res.body.detail ?? res.body.message).toMatch(
        /Built-in system roles cannot be deleted/,
      );
    });

    it("Cross-Tenant Isolation: School A principal cannot access or modify School B roles", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const schoolBRole = await prisma.role.findFirst({
        where: { schoolId: schoolBId, slug: "principal" },
      });

      const res = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${schoolBRole!.id}`)
        .set("Authorization", `Bearer ${principalAToken}`); // School A token

      expect(res.status).toBe(404);
    });

    it("Last-Admin Lockout Guard: cannot unassign the sole administrator of a school", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      // Another user created with admin privileges to execute the request on principalA
      const subAdminId = uuidv7();
      await prisma.user.create({
        data: {
          id: subAdminId,
          schoolId: schoolAId,
          email: "subadmin@alpha.com",
          firstName: "Sub",
          lastName: "Admin",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });

      await prisma.userRole.create({
        data: {
          schoolId: schoolAId,
          userId: subAdminId,
          roleId: principalRole!.id,
        },
      });

      const subAdminToken = (
        await tokenService.createAccessToken({
          userId: subAdminId,
          schoolId: schoolAId,
          sessionId: "sess-sub-admin",
        })
      ).token;

      // First unassign succeeds because there are 2 admins (principalA and subAdmin)
      const firstUnassign = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          userId: subAdminId,
          roleId: principalRole!.id,
        });
      expect(firstUnassign.status).toBe(200);

      // Now only 1 admin remains (principalA). Attempting to unassign principalA MUST fail!
      // Using subAdminToken (which retains cached permissions until refreshed) or an admin token:
      const secondUnassign = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          userId: principalAId,
          roleId: principalRole!.id,
        });

      expect(secondUnassign.status).toBe(400);
      expect(secondUnassign.body.code).toBe("CANNOT_REMOVE_LAST_ADMIN");
      expect(secondUnassign.body.detail ?? secondUnassign.body.message).toMatch(
        /CANNOT_REMOVE_LAST_ADMIN/,
      );
    });

    it("Last-Admin Concurrency Test: concurrent unassign attempts cannot leave zero admins", async () => {
      if (process.env.CI && !dbAvailable) {
        throw new Error("Database is required in CI for concurrency testing");
      }
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      // Ensure 2 admins exist
      const admin2Id = uuidv7();
      await prisma.user.create({
        data: {
          id: admin2Id,
          schoolId: schoolAId,
          email: "admin2@alpha.com",
          firstName: "Admin",
          lastName: "Two",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: schoolAId,
          userId: admin2Id,
          roleId: principalRole!.id,
        },
      });

      try {
        // Fire two concurrent unassignments that would leave zero admins if unserialized
        const [res1, res2] = await Promise.all([
          request(app.getHttpServer())
            .post("/api/v1/identity/roles/unassign")
            .set("Authorization", `Bearer ${principalAToken}`)
            .send({ userId: principalAId, roleId: principalRole!.id }),
          request(app.getHttpServer())
            .post("/api/v1/identity/roles/unassign")
            .set("Authorization", `Bearer ${principalAToken}`)
            .send({ userId: admin2Id, roleId: principalRole!.id }),
        ]);

        // Exactly one must succeed (200) and one must fail (400 Bad Request) to guarantee never zero admins
        const statuses = [res1.status, res2.status].sort();
        expect(statuses).toEqual([200, 400]);

        const failedRes = res1.status === 400 ? res1 : res2;
        expect(failedRes.body.code).toBe("CANNOT_REMOVE_LAST_ADMIN");
        expect(failedRes.body.detail ?? failedRes.body.message).toMatch(/CANNOT_REMOVE_LAST_ADMIN/);

        // Confirm in DB that exactly 1 active admin still exists
        const remainingAdmins = await prisma.userRole.count({
          where: { schoolId: schoolAId, roleId: principalRole!.id },
        });
        expect(remainingAdmins).toBe(1);
      } finally {
        // Clean up admin2 and restore principalA as the sole active administrator
        await prisma.userRole
          .deleteMany({
            where: { schoolId: schoolAId, userId: admin2Id },
          })
          .catch(() => {});
        await prisma.user
          .delete({
            where: { id: admin2Id },
          })
          .catch(() => {});
        await prisma.user
          .update({
            where: { id: principalAId },
            data: { isActive: true },
          })
          .catch(() => {});
        await prisma.userRole
          .upsert({
            where: {
              schoolId_userId_roleId: {
                schoolId: schoolAId,
                userId: principalAId,
                roleId: principalRole!.id,
              },
            },
            update: {},
            create: {
              schoolId: schoolAId,
              userId: principalAId,
              roleId: principalRole!.id,
            },
          })
          .catch(() => {});
        await redisService
          .getClient()
          ?.del(`auth:perm:${schoolAId}:${principalAId}`)
          .catch(() => {});
      }
    });

    it("Last-Admin Deactivation Guard: rejects deactivating the last active administrator", async () => {
      if (process.env.CI && !dbAvailable) {
        throw new Error("Database is required in CI");
      }
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      try {
        const res = await request(app.getHttpServer())
          .post(`/api/v1/identity/users/${principalAId}/deactivate`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(400);

        expect(res.body.code).toBe("CANNOT_REMOVE_LAST_ADMIN");
        expect(res.body.detail ?? res.body.message).toMatch(/CANNOT_REMOVE_LAST_ADMIN/);

        const user = await prisma.user.findUnique({ where: { id: principalAId } });
        expect(user?.isActive).toBe(true);
      } finally {
        await prisma.user
          .update({
            where: { id: principalAId },
            data: { isActive: true },
          })
          .catch(() => {});
        await redisService
          .getClient()
          ?.del(`auth:perm:${schoolAId}:${principalAId}`)
          .catch(() => {});
      }
    });

    it("Last-Admin Role Edit Guard: rejects stripping admin permissions from role when it would leave zero admins", async () => {
      if (process.env.CI && !dbAvailable) {
        throw new Error("Database is required in CI");
      }
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      const soleAdminUserId = uuidv7();
      let customAdminId: string | undefined;
      let editorRoleId: string | undefined;

      try {
        // Create a second user who holds customAdmin
        await prisma.user.create({
          data: {
            id: soleAdminUserId,
            schoolId: schoolAId,
            email: "soleadmin@alpha.com",
            firstName: "Sole",
            lastName: "Admin",
            isActive: true,
          },
        });

        // Create a custom admin role
        const customAdmin = await prisma.role.create({
          data: {
            schoolId: schoolAId,
            name: "Sole Admin Role",
            slug: "sole-admin-" + uuidv7().substring(0, 8),
            isSystem: false,
          },
        });
        customAdminId = customAdmin.id;

        const perms = await prisma.permission.findMany({
          where: {
            code: {
              in: [
                "identity.role.assign",
                "tenancy.school.update",
                "identity.role.read",
                "identity.role.update",
              ],
            },
          },
        });
        for (const p of perms) {
          await prisma.rolePermission.create({
            data: { schoolId: schoolAId, roleId: customAdmin.id, permissionId: p.id },
          });
        }

        // Assign soleAdminUserId to customAdmin
        await prisma.userRole.create({
          data: { schoolId: schoolAId, userId: soleAdminUserId, roleId: customAdmin.id },
        });

        // Create editor role for principalA (has update permissions but NOT admin)
        const editorRole = await prisma.role.create({
          data: {
            schoolId: schoolAId,
            name: "Role Editor",
            slug: "role-editor-" + uuidv7().substring(0, 8),
            isSystem: false,
          },
        });
        editorRoleId = editorRole.id;

        const editorPerms = await prisma.permission.findMany({
          where: { code: { in: ["identity.role.read", "identity.role.update"] } },
        });
        for (const p of editorPerms) {
          await prisma.rolePermission.create({
            data: { schoolId: schoolAId, roleId: editorRole.id, permissionId: p.id },
          });
        }

        // Swap principalA to editorRole
        await prisma.userRole.deleteMany({
          where: { schoolId: schoolAId, userId: principalAId },
        });
        await prisma.userRole.create({
          data: { schoolId: schoolAId, userId: principalAId, roleId: editorRole.id },
        });
        await redisService.getClient()?.del(`auth:perm:${schoolAId}:${principalAId}`);

        // Attempt to update customAdmin to strip admin permissions (leaving only identity.role.read)
        const res = await request(app.getHttpServer())
          .put(`/api/v1/identity/roles/${customAdmin.id}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({
            name: "Demoted Role",
            permissionCodes: ["identity.role.read"],
          })
          .expect(400);

        expect(res.body.code).toBe("CANNOT_REMOVE_LAST_ADMIN");
        expect(res.body.detail ?? res.body.message).toMatch(/CANNOT_REMOVE_LAST_ADMIN/);
      } finally {
        // Restore principalA to principal role and clean up
        await prisma.userRole
          .deleteMany({
            where: { schoolId: schoolAId, userId: soleAdminUserId },
          })
          .catch(() => {});
        await prisma.user.delete({ where: { id: soleAdminUserId } }).catch(() => {});
        await prisma.userRole
          .deleteMany({ where: { schoolId: schoolAId, userId: principalAId } })
          .catch(() => {});
        await prisma.userRole
          .create({
            data: { schoolId: schoolAId, userId: principalAId, roleId: principalRole!.id },
          })
          .catch(() => {});
        const roleIdsToClean = [customAdminId, editorRoleId].filter(Boolean) as string[];
        if (roleIdsToClean.length > 0) {
          await prisma.rolePermission
            .deleteMany({
              where: { schoolId: schoolAId, roleId: { in: roleIdsToClean } },
            })
            .catch(() => {});
          await prisma.role
            .deleteMany({
              where: { schoolId: schoolAId, id: { in: roleIdsToClean } },
            })
            .catch(() => {});
        }
        await redisService
          .getClient()
          ?.del(`auth:perm:${schoolAId}:${principalAId}`)
          .catch(() => {});
      }
    });

    it("Last-Admin Role Deletion Guard: rejects deleting an admin role when no other active admin exists", async () => {
      if (process.env.CI && !dbAvailable) {
        throw new Error("Database is required in CI");
      }
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const principalRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      // Built-in system role deletion is rejected with 403 Forbidden
      const delSysRes = await request(app.getHttpServer())
        .delete(`/api/v1/identity/roles/${principalRole!.id}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(403);
      expect(delSysRes.body.code).toBe("SYSTEM_ROLE_IMMUTABLE");
      expect(delSysRes.body.detail ?? delSysRes.body.message).toMatch(/Built-in system roles/);

      let customAdminId: string | undefined;
      let deleterRoleId: string | undefined;

      try {
        // Create a custom admin role
        const customAdmin = await prisma.role.create({
          data: {
            schoolId: schoolAId,
            name: "Last Custom Admin",
            slug: "last-custom-admin-" + uuidv7().substring(0, 8),
            isSystem: false,
          },
        });
        customAdminId = customAdmin.id;

        const perms = await prisma.permission.findMany({
          where: {
            code: {
              in: [
                "identity.role.assign",
                "tenancy.school.update",
                "identity.role.read",
                "identity.role.delete",
              ],
            },
          },
        });
        for (const p of perms) {
          await prisma.rolePermission.create({
            data: { schoolId: schoolAId, roleId: customAdmin.id, permissionId: p.id },
          });
        }

        // Create a deleter role with delete permission but NOT admin
        const deleterRole = await prisma.role.create({
          data: {
            schoolId: schoolAId,
            name: "Role Deleter",
            slug: "role-deleter-" + uuidv7().substring(0, 8),
            isSystem: false,
          },
        });
        deleterRoleId = deleterRole.id;

        const delPerms = await prisma.permission.findMany({
          where: { code: { in: ["identity.role.read", "identity.role.delete"] } },
        });
        for (const p of delPerms) {
          await prisma.rolePermission.create({
            data: { schoolId: schoolAId, roleId: deleterRole.id, permissionId: p.id },
          });
        }

        // Swap principalA to deleterRole (so no other admin exists in the school)
        await prisma.userRole.deleteMany({ where: { schoolId: schoolAId, userId: principalAId } });
        await prisma.userRole.create({
          data: { schoolId: schoolAId, userId: principalAId, roleId: deleterRole.id },
        });
        await redisService.getClient()?.del(`auth:perm:${schoolAId}:${principalAId}`);

        // Attempt to delete customAdmin: countOtherActiveAdmins is 0, so it fails with 400 CANNOT_REMOVE_LAST_ADMIN
        const res = await request(app.getHttpServer())
          .delete(`/api/v1/identity/roles/${customAdmin.id}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(400);

        expect(res.body.code).toBe("CANNOT_REMOVE_LAST_ADMIN");
        expect(res.body.detail ?? res.body.message).toMatch(/CANNOT_REMOVE_LAST_ADMIN/);
      } finally {
        // Restore principalA
        await prisma.userRole
          .deleteMany({ where: { schoolId: schoolAId, userId: principalAId } })
          .catch(() => {});
        await prisma.userRole
          .create({
            data: { schoolId: schoolAId, userId: principalAId, roleId: principalRole!.id },
          })
          .catch(() => {});
        const roleIdsToClean = [customAdminId, deleterRoleId].filter(Boolean) as string[];
        if (roleIdsToClean.length > 0) {
          await prisma.rolePermission
            .deleteMany({
              where: { schoolId: schoolAId, roleId: { in: roleIdsToClean } },
            })
            .catch(() => {});
          await prisma.role
            .deleteMany({
              where: { schoolId: schoolAId, id: { in: roleIdsToClean } },
            })
            .catch(() => {});
        }
        await redisService
          .getClient()
          ?.del(`auth:perm:${schoolAId}:${principalAId}`)
          .catch(() => {});
      }
    });

    it("Stale Token Defense: revoked role immediately blocks unexpired JWT on next request", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Create temporary user and assign custom role
      const tempUserId = uuidv7();
      await prisma.user.create({
        data: {
          id: tempUserId,
          schoolId: schoolAId,
          email: "temp@alpha.com",
          firstName: "Temp",
          lastName: "User",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });

      const tempRole = await prisma.role.create({
        data: {
          schoolId: schoolAId,
          name: "Temporary Viewer",
          slug: "temp-viewer-" + Date.now(),
          isSystem: false,
        },
      });

      const readPerm = await prisma.permission.findFirst({
        where: { code: "identity.role.read" },
      });
      await prisma.rolePermission.create({
        data: {
          schoolId: schoolAId,
          roleId: tempRole.id,
          permissionId: readPerm!.id,
        },
      });

      await prisma.userRole.create({
        data: {
          schoolId: schoolAId,
          userId: tempUserId,
          roleId: tempRole.id,
        },
      });

      // 2. Generate valid 15-minute access token
      const tempToken = (
        await tokenService.createAccessToken({
          userId: tempUserId,
          schoolId: schoolAId,
          sessionId: "sess-temp-1",
        })
      ).token;

      // 3. User makes request: succeeds with 200 OK
      const initialReq = await request(app.getHttpServer())
        .get("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${tempToken}`);
      expect(initialReq.status).toBe(200);

      // 4. Admin revokes the role assignment (which purges Redis permission cache)
      const unassignRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles/unassign")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          userId: tempUserId,
          roleId: tempRole.id,
        });
      expect(unassignRes.status).toBe(200);

      // 5. User immediately re-executes request with SAME valid token: must be rejected with 403 Forbidden!
      const subsequentReq = await request(app.getHttpServer())
        .get("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${tempToken}`);

      expect(subsequentReq.status).toBe(403);
    });

    it("Redis-Down Fallback: permission checks fall back to PostgreSQL and succeed when Redis is down", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Mock redisService.getClient to return disconnected client
      const realGetClient = redisService.getClient.bind(redisService);
      jest.spyOn(redisService, "getClient").mockReturnValue(null as any);

      try {
        const res = await request(app.getHttpServer())
          .get("/api/v1/identity/roles")
          .set("Authorization", `Bearer ${principalAToken}`);

        // DB fallback must allow the authorized request through with 200 OK
        expect(res.status).toBe(200);
      } finally {
        jest.spyOn(redisService, "getClient").mockImplementation(realGetClient);
      }
    });

    it("Redis-Down Role Change: fails role mutation and rolls back DB transaction if Redis cache eviction fails", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Create a test user in school A
      const testUserId = uuidv7();
      await prisma.user.create({
        data: {
          id: testUserId,
          schoolId: schoolAId,
          email: `redis-down-${Date.now()}@alpha.com`,
          firstName: "Redis",
          lastName: "DownTest",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });

      const teacherRole = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "teacher" },
      });

      // 2. Mock redisService.getClient to return null (Redis down / disconnected)
      const redisSpy = jest.spyOn(redisService, "getClient").mockReturnValue(null as any);

      try {
        // 3. Attempt to assign role: must fail (500) because evictUser throws when Redis is down
        const res = await request(app.getHttpServer())
          .post("/api/v1/identity/roles/assign")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({
            userId: testUserId,
            roleId: teacherRole!.id,
          });

        expect(res.status).toBe(500);

        // 4. Verify DB rollback: userRole must NOT exist in the database!
        const assignment = await prisma.userRole.findFirst({
          where: {
            schoolId: schoolAId,
            userId: testUserId,
            roleId: teacherRole!.id,
          },
        });
        expect(assignment).toBeNull();
      } finally {
        redisSpy.mockRestore();
        await prisma.userRole
          .deleteMany({
            where: { schoolId: schoolAId, userId: testUserId },
          })
          .catch(() => {});
        await prisma.user
          .delete({
            where: { id: testUserId },
          })
          .catch(() => {});
      }
    });

    it("should run cleanup migration as progresseye_owner under FORCE RLS, removing platform_admin role/perms/users and leaving 12 tenant roles", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const schoolCleanupId = uuidv7();
      const testUserId = uuidv7();

      // 1. Seed tenant school
      await prisma.school.create({
        data: {
          id: schoolCleanupId,
          name: "Cleanup Test Academy",
          slug: `cleanup-${Date.now().toString().slice(-6)}`,
          isActive: true,
        },
      });

      // 2. Seed 12 tenant built-in roles
      await roleService.seedBuiltInRolesForSchool(schoolCleanupId);

      // 3. Inject a legacy 13a platform_admin role with role_permissions and user_roles in this tenant school
      const platformAdminRoleId = uuidv7();
      await prisma.$executeRaw`
        INSERT INTO roles (id, school_id, name, slug, description, is_system, created_at, updated_at)
        VALUES (${platformAdminRoleId}::uuid, ${schoolCleanupId}::uuid, 'Platform Administrator', 'platform_admin', 'Legacy tenant platform admin', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `;

      // Create test user in this school
      await prisma.user.create({
        data: {
          id: testUserId,
          schoolId: schoolCleanupId,
          email: `cleanup-user-${Date.now()}@test.internal`,
          firstName: "Cleanup",
          lastName: "User",
          isActive: true,
          isTwoFactorEnabled: true,
        },
      });

      // Link user_role and role_permission to platform_admin in this tenant school
      const anyPerm = await prisma.permission.findFirst();
      if (anyPerm) {
        await prisma.$executeRaw`
          INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
          VALUES (gen_random_uuid(), ${schoolCleanupId}::uuid, ${platformAdminRoleId}::uuid, ${anyPerm.id}::uuid, CURRENT_TIMESTAMP);
        `;
      }
      await prisma.$executeRaw`
        INSERT INTO user_roles (id, school_id, user_id, role_id, created_at)
        VALUES (gen_random_uuid(), ${schoolCleanupId}::uuid, ${testUserId}::uuid, ${platformAdminRoleId}::uuid, CURRENT_TIMESTAMP);
      `;

      // Verify that before cleanup, 13 roles exist for this school (including platform_admin)
      const countBefore = await prisma.role.count({ where: { schoolId: schoolCleanupId } });
      expect(countBefore).toBe(13);

      // 4. Run the cleanup migration block by reading the actual migration file from disk
      const migrationPath = path.resolve(
        __dirname,
        "../../prisma/migrations/20261111000000_platform_provisioning_and_system_tenant/migration.sql",
      );
      const migrationSql = fs.readFileSync(migrationPath, "utf8");

      // Extract Section 5 DO block from migration.sql
      const match = migrationSql.match(/-- 5\. Data Cleanup[\s\S]*?(DO \$\$[\s\S]*?END \$\$;)/);
      if (!match || !match[1]) {
        throw new Error("Section 5 cleanup DO block not found in migration.sql");
      }
      const cleanupSql = match[1];

      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET ROLE progresseye_owner;`);
        try {
          await tx.$executeRawUnsafe(cleanupSql);
        } finally {
          await tx.$executeRawUnsafe(`RESET ROLE;`);
        }
      });

      // 5. Assert: platform_admin role is deleted
      const platformAdminAfter = await prisma.role.findFirst({
        where: { schoolId: schoolCleanupId, slug: "platform_admin" },
      });
      expect(platformAdminAfter).toBeNull();

      // Assert: orphaned role_permissions and user_roles are removed
      const rolePermsAfter = await prisma.rolePermission.count({
        where: { schoolId: schoolCleanupId, roleId: platformAdminRoleId },
      });
      expect(rolePermsAfter).toBe(0);

      const userRolesAfter = await prisma.userRole.count({
        where: { schoolId: schoolCleanupId, roleId: platformAdminRoleId },
      });
      expect(userRolesAfter).toBe(0);

      // Assert: exactly 12 built-in tenant roles remain
      const totalRolesAfter = await prisma.role.count({
        where: { schoolId: schoolCleanupId },
      });
      expect(totalRolesAfter).toBe(12);
    });
  });

  describe("Phase 13b-2: 2FA Enforcement for Sensitive Roles", () => {
    it("should reject requests with 403 TWO_FACTOR_REQUIRED when a principal lacks 2FA on protected route", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // Temporarily disable 2FA for principalA
      await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
      await prisma.user.update({
        where: { id: principalAId },
        data: { isTwoFactorEnabled: false },
      });
      // Flush Redis permission cache so PoliciesGuard re-evaluates
      await redisService
        .getClient()
        ?.flushall()
        .catch(() => {});

      try {
        const res = await request(app.getHttpServer())
          .get("/api/v1/identity/roles")
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(403);

        expect(res.body.code).toBe("TWO_FACTOR_REQUIRED");
        expect(res.body.detail ?? res.body.message).toMatch(/TWO_FACTOR_REQUIRED/);
      } finally {
        // Restore 2FA for principalA
        await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
        await prisma.user.update({
          where: { id: principalAId },
          data: { isTwoFactorEnabled: true },
        });
        await redisService
          .getClient()
          ?.flushall()
          .catch(() => {});
      }
    });

    it("should reject un-enrolled principal with 403 TWO_FACTOR_REQUIRED and allow enrolled principal on every non-exempt @Authenticated route", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const unEnrolledPrincipalId = uuidv7();
      const unEnrolledPasswordHash = await argon2.hash(rawPassword);
      const principalRoleA = await prisma.role.findFirst({
        where: { schoolId: schoolAId, slug: "principal" },
      });

      await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
      await prisma.user.create({
        data: {
          id: unEnrolledPrincipalId,
          schoolId: schoolAId,
          email: "unenrolled-principal@alpha.com",
          firstName: "Unenrolled",
          lastName: "Principal",
          passwordHash: unEnrolledPasswordHash,
          isActive: true,
          isTwoFactorEnabled: false,
        },
      });
      await prisma.userRole.create({
        data: {
          schoolId: schoolAId,
          userId: unEnrolledPrincipalId,
          roleId: principalRoleA!.id,
        },
      });

      const unEnrolledSess = await tokenService.createAccessToken({
        userId: unEnrolledPrincipalId,
        schoolId: schoolAId,
        sessionId: uuidv7(),
      });
      const unEnrolledToken = unEnrolledSess.token;

      try {
        // 1. GET /api/v1/auth/me
        const me403 = await request(app.getHttpServer())
          .get("/api/v1/auth/me")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .expect(403);
        expect(me403.body.detail ?? me403.body.message).toMatch(/TWO_FACTOR_REQUIRED/);

        await request(app.getHttpServer())
          .get("/api/v1/auth/me")
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);

        // 2. GET /api/v1/identity/users/me/effective-permissions
        const eff403 = await request(app.getHttpServer())
          .get("/api/v1/identity/users/me/effective-permissions")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .expect(403);
        expect(eff403.body.detail ?? eff403.body.message).toMatch(/TWO_FACTOR_REQUIRED/);

        await request(app.getHttpServer())
          .get("/api/v1/identity/users/me/effective-permissions")
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);

        // 3. POST /api/v1/auth/change-password
        const cp403 = await request(app.getHttpServer())
          .post("/api/v1/auth/change-password")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .send({ currentPassword: rawPassword, newPassword: "NewStrongPassword123!" })
          .expect(403);
        expect(cp403.body.detail ?? cp403.body.message).toMatch(/TWO_FACTOR_REQUIRED/);

        // Enrolled principal passes 2FA guard (reaches validation/handler, not 403 TWO_FACTOR_REQUIRED)
        const cpEnrolled = await request(app.getHttpServer())
          .post("/api/v1/auth/change-password")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ currentPassword: "WrongPassword123!", newPassword: "NewStrongPassword123!" });
        expect(cpEnrolled.status).not.toBe(403);

        // 4. POST /api/v1/auth/logout-all
        const la403 = await request(app.getHttpServer())
          .post("/api/v1/auth/logout-all")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .send({})
          .expect(403);
        expect(la403.body.detail ?? la403.body.message).toMatch(/TWO_FACTOR_REQUIRED/);

        await request(app.getHttpServer())
          .post("/api/v1/auth/logout-all")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({})
          .expect(200);

        // 5. POST /api/v1/auth/2fa/disable
        const dis403 = await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/disable")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .send({ password: rawPassword, code: "000000" })
          .expect(403);
        expect(dis403.body.detail ?? dis403.body.message).toMatch(/TWO_FACTOR_REQUIRED/);

        const disEnrolled = await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/disable")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ password: rawPassword, code: "000000" });
        expect(disEnrolled.status).not.toBe(403);

        // 6. POST /api/v1/auth/2fa/recovery/regenerate
        const reg403 = await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/recovery/regenerate")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .send({ password: rawPassword })
          .expect(403);
        expect(reg403.body.detail ?? reg403.body.message).toMatch(/TWO_FACTOR_REQUIRED/);

        const regEnrolled = await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/recovery/regenerate")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ password: "WrongPassword123!" });
        expect(regEnrolled.status).not.toBe(403);

        // Exempt @Authenticated routes allow un-enrolled principal
        await request(app.getHttpServer())
          .get("/api/v1/auth/sessions")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .expect(200);

        const delRes = await request(app.getHttpServer())
          .delete(`/api/v1/auth/sessions/${uuidv7()}`)
          .set("Authorization", `Bearer ${unEnrolledToken}`);
        expect(delRes.status).not.toBe(403);

        await request(app.getHttpServer())
          .post("/api/v1/auth/2fa/setup")
          .set("Authorization", `Bearer ${unEnrolledToken}`)
          .send({})
          .expect(200);
      } finally {
        await prisma.$executeRaw`SELECT set_config('app.current_school_id', ${schoolAId}, true)`;
        await prisma.userRole
          .deleteMany({ where: { schoolId: schoolAId, userId: unEnrolledPrincipalId } })
          .catch(() => {});
        await prisma.user.delete({ where: { id: unEnrolledPrincipalId } }).catch(() => {});
      }
    });

    it("should preserve requires2Fa=true when cloning a sensitive role and requires2Fa=false for non-sensitive role", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      // 1. Create a sensitive custom role and clone it
      const sensitiveRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Sensitive Assistant",
          slug: `sensitive-assistant-${Date.now().toString().slice(-4)}`,
          permissionCodes: ["identity.role.create", "identity.role.read"],
        })
        .expect(201);

      const sensitiveGet = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${sensitiveRes.body.id}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);
      expect(sensitiveGet.body.requires2Fa).toBe(true);

      const sensitiveClone = await request(app.getHttpServer())
        .post(`/api/v1/identity/roles/${sensitiveRes.body.id}/clone`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Sensitive Assistant Clone",
          slug: `sensitive-clone-${Date.now().toString().slice(-4)}`,
        })
        .expect(201);

      const sensitiveCloneGet = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${sensitiveClone.body.id}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);
      expect(sensitiveCloneGet.body.requires2Fa).toBe(true);

      // 2. Create a non-sensitive custom role and clone it
      const nonSensitiveRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Basic Viewer",
          slug: `basic-viewer-${Date.now().toString().slice(-4)}`,
          permissionCodes: ["academic.class.read"],
        })
        .expect(201);

      const nonSensitiveGet = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${nonSensitiveRes.body.id}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);
      expect(nonSensitiveGet.body.requires2Fa).toBe(false);

      const nonSensitiveClone = await request(app.getHttpServer())
        .post(`/api/v1/identity/roles/${nonSensitiveRes.body.id}/clone`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Basic Viewer Clone",
          slug: `basic-viewer-clone-${Date.now().toString().slice(-4)}`,
        })
        .expect(201);

      const nonSensitiveCloneGet = await request(app.getHttpServer())
        .get(`/api/v1/identity/roles/${nonSensitiveClone.body.id}`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);
      expect(nonSensitiveCloneGet.body.requires2Fa).toBe(false);
    });
  });

  describe("Phase 13b-2: Matrix Migration Execution as progresseye_owner Under FORCE RLS", () => {
    it("should run 20261113000000 matrix migration SQL as progresseye_owner across two seeded schools idempotently", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const dbUrlStr = process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5432/test_db";
      const dbUrlBase = dbUrlStr.substring(0, dbUrlStr.lastIndexOf("/"));
      const urlObj = new URL(dbUrlStr);
      const ownerSecret = process.env.OWNER_ROLE_SECRET ?? "";
      const ownerAuth = ownerSecret ? `:${ownerSecret}` : "";
      const tempDbName = "test_e2e_matrix_mig";
      const tempDbUrl = `${dbUrlBase}/${tempDbName}`;
      const ownerTempDbUrl = `postgresql://progresseye_owner${ownerAuth}@${urlObj.hostname}:${urlObj.port || "5432"}/${tempDbName}`;

      const adminPrisma = new PrismaClient({
        datasources: { db: { url: `${dbUrlBase}/postgres` } },
      });
      await adminPrisma.$connect();
      await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${tempDbName};`);
      await adminPrisma.$executeRawUnsafe(`CREATE DATABASE ${tempDbName};`);

      const tempPrisma = new PrismaClient({ datasources: { db: { url: tempDbUrl } } });
      await tempPrisma.$connect();

      const migrationsDir = path.resolve(__dirname, "../../prisma/migrations");
      const baselineMigrations = [
        "20261012000000_enable_postgresql_extensions",
        "20261024000000_create_public_leads",
        "20261024010000_add_notified_at_to_leads",
        "20261102000000_tenancy_and_row_level_security",
        "20261108000000_auth_and_session_foundation",
        "20261109000000_account_lifecycle_and_reset_tokens",
        "20261110000000_two_factor_auth_and_recovery_codes",
        "20261111000000_platform_provisioning_and_system_tenant",
      ];

      try {
        for (const mig of baselineMigrations) {
          const migFile = path.join(migrationsDir, mig, "migration.sql");
          execSync(`pnpm prisma db execute --file "${migFile}" --url "${tempDbUrl}"`, {
            encoding: "utf8",
          });
        }

        const schoolM1 = uuidv7();
        const schoolM2 = uuidv7();
        const trimmedSlugs = [
          "librarian",
          "transport_manager",
          "hostel_warden",
          "nurse",
          "counselor",
        ];

        // Seed 2 schools with old 13a permissions + teacher & principal negative controls
        await tempPrisma.$executeRawUnsafe(`
          INSERT INTO schools (id, slug, name, is_active, updated_at)
          VALUES
            ('${schoolM1}'::uuid, 'matrix-1', 'Matrix School 1', true, CURRENT_TIMESTAMP),
            ('${schoolM2}'::uuid, 'matrix-2', 'Matrix School 2', true, CURRENT_TIMESTAMP);
        `);

        await tempPrisma.$executeRawUnsafe(`
          INSERT INTO permissions (id, code, module, description, created_at)
          VALUES
            (gen_random_uuid(), 'finance.payment.record', 'finance', 'Record fee payments', CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'people.student.read', 'people', 'View student directory', CURRENT_TIMESTAMP),
            (gen_random_uuid(), 'tenancy.school.update', 'tenancy', 'Update school settings', CURRENT_TIMESTAMP)
          ON CONFLICT (code) DO NOTHING;
        `);

        for (const sId of [schoolM1, schoolM2]) {
          // Parent with old finance.payment.record
          await tempPrisma.$executeRawUnsafe(`
            INSERT INTO roles (id, school_id, name, slug, is_system, created_at, updated_at)
            VALUES (gen_random_uuid(), '${sId}'::uuid, 'Parent', 'parent', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
          `);
          await tempPrisma.$executeRawUnsafe(`
            INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
            VALUES (
              gen_random_uuid(),
              '${sId}'::uuid,
              (SELECT id FROM roles WHERE school_id = '${sId}'::uuid AND slug = 'parent'),
              (SELECT id FROM permissions WHERE code = 'finance.payment.record'),
              CURRENT_TIMESTAMP
            );
          `);

          // 5 trimmed roles with people.student.read
          for (const slug of trimmedSlugs) {
            await tempPrisma.$executeRawUnsafe(`
              INSERT INTO roles (id, school_id, name, slug, is_system, created_at, updated_at)
              VALUES (gen_random_uuid(), '${sId}'::uuid, '${slug}', '${slug}', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
            `);
            await tempPrisma.$executeRawUnsafe(`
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

          // Teacher (negative control: must keep people.student.read)
          await tempPrisma.$executeRawUnsafe(`
            INSERT INTO roles (id, school_id, name, slug, is_system, created_at, updated_at)
            VALUES (gen_random_uuid(), '${sId}'::uuid, 'Teacher', 'teacher', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
          `);
          await tempPrisma.$executeRawUnsafe(`
            INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
            VALUES (
              gen_random_uuid(),
              '${sId}'::uuid,
              (SELECT id FROM roles WHERE school_id = '${sId}'::uuid AND slug = 'teacher'),
              (SELECT id FROM permissions WHERE code = 'people.student.read'),
              CURRENT_TIMESTAMP
            );
          `);

          // Principal (negative control: must remain untouched)
          await tempPrisma.$executeRawUnsafe(`
            INSERT INTO roles (id, school_id, name, slug, is_system, created_at, updated_at)
            VALUES (gen_random_uuid(), '${sId}'::uuid, 'Principal', 'principal', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
          `);
          await tempPrisma.$executeRawUnsafe(`
            INSERT INTO role_permissions (id, school_id, role_id, permission_id, created_at)
            VALUES (
              gen_random_uuid(),
              '${sId}'::uuid,
              (SELECT id FROM roles WHERE school_id = '${sId}'::uuid AND slug = 'principal'),
              (SELECT id FROM permissions WHERE code = 'tenancy.school.update'),
              CURRENT_TIMESTAMP
            );
          `);
        }

        // Positive control: assert old state BEFORE running migration
        for (const sId of [schoolM1, schoolM2]) {
          const oldParentPerms = await tempPrisma.$queryRaw<Array<{ code: string }>>`
            SELECT p.code FROM role_permissions rp
            JOIN roles r ON r.id = rp.role_id
            JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.school_id = ${sId}::uuid AND r.slug = 'parent'
          `;
          expect(oldParentPerms.map((p) => p.code)).toEqual(["finance.payment.record"]);

          const oldTrimmed = await tempPrisma.$queryRaw<Array<{ slug: string }>>`
            SELECT r.slug FROM role_permissions rp
            JOIN roles r ON r.id = rp.role_id
            JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.school_id = ${sId}::uuid
              AND r.slug IN ('librarian', 'transport_manager', 'hostel_warden', 'nurse', 'counselor')
              AND p.code = 'people.student.read'
          `;
          expect(oldTrimmed).toHaveLength(5);
        }

        await tempPrisma.$executeRawUnsafe(`GRANT ALL ON SCHEMA public TO progresseye_owner;`);

        // Execute the WHOLE 20261113000000 migration.sql file once on the fresh database as progresseye_owner (fails loudly on any SQL error)
        const migrationPath = path.join(
          migrationsDir,
          "20261113000000_phase13b2_matrix_and_school_invites",
          "migration.sql",
        );
        execSync(`pnpm prisma db execute --file "${migrationPath}" --url "${ownerTempDbUrl}"`, {
          encoding: "utf8",
        });

        // Re-run Section 4 (matrix data migration) as progresseye_owner to verify idempotency
        const fullSql = fs.readFileSync(migrationPath, "utf8");
        const section4Marker =
          "-- 4. Role Permission Data Migration: update built-in roles across all schools under tenant context";
        const markerIdx = fullSql.indexOf(section4Marker);
        if (markerIdx === -1) {
          throw new Error(`Expected Section 4 marker not found in ${migrationPath}`);
        }
        const section4Sql = fullSql.slice(markerIdx);
        const section4TmpPath = path.join(os.tmpdir(), `matrix-sec4-${Date.now()}.sql`);
        fs.writeFileSync(section4TmpPath, section4Sql, "utf8");
        try {
          execSync(`pnpm prisma db execute --file "${section4TmpPath}" --url "${ownerTempDbUrl}"`, {
            encoding: "utf8",
          });
        } finally {
          if (fs.existsSync(section4TmpPath)) {
            fs.unlinkSync(section4TmpPath);
          }
        }

        // Verify both schools updated + negative controls (teacher & principal) untouched
        for (const sId of [schoolM1, schoolM2]) {
          const parentPerms = await tempPrisma.$queryRaw<Array<{ code: string }>>`
            SELECT p.code FROM role_permissions rp
            JOIN roles r ON r.id = rp.role_id
            JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.school_id = ${sId}::uuid AND r.slug = 'parent'
          `;
          const parentCodes = parentPerms.map((p) => p.code);
          expect(parentCodes).toContain("finance.payment.pay");
          expect(parentCodes).not.toContain("finance.payment.record");

          const trimmedWithStudentRead = await tempPrisma.$queryRaw<Array<{ slug: string }>>`
            SELECT r.slug FROM role_permissions rp
            JOIN roles r ON r.id = rp.role_id
            JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.school_id = ${sId}::uuid
              AND r.slug IN ('librarian', 'transport_manager', 'hostel_warden', 'nurse', 'counselor')
              AND p.code = 'people.student.read'
          `;
          expect(trimmedWithStudentRead).toHaveLength(0);

          const teacherPerms = await tempPrisma.$queryRaw<Array<{ code: string }>>`
            SELECT p.code FROM role_permissions rp
            JOIN roles r ON r.id = rp.role_id
            JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.school_id = ${sId}::uuid AND r.slug = 'teacher'
          `;
          expect(teacherPerms.map((p) => p.code)).toContain("people.student.read");

          const principalPerms = await tempPrisma.$queryRaw<Array<{ code: string }>>`
            SELECT p.code FROM role_permissions rp
            JOIN roles r ON r.id = rp.role_id
            JOIN permissions p ON p.id = rp.permission_id
            WHERE rp.school_id = ${sId}::uuid AND r.slug = 'principal'
          `;
          expect(principalPerms.map((p) => p.code)).toContain("tenancy.school.update");
        }
      } finally {
        await tempPrisma.$disconnect();
        await adminPrisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${tempDbName} WITH (FORCE);`);
        await adminPrisma.$disconnect();
      }
    }, 60000);
  });

  describe("Phase 14c-0: User Directory, Role Concurrency & Validation Parity E2E", () => {
    it("GET /api/v1/identity/users: allows principal with allowlisted keys and cross-school isolation", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const allowedRes = await request(app.getHttpServer())
        .get("/api/v1/identity/users?limit=100")
        .set("Authorization", `Bearer ${principalAToken}`)
        .expect(200);
      expect(Array.isArray(allowedRes.body.items)).toBe(true);
      expect(allowedRes.body.page).toBe(1);
      expect(allowedRes.body.limit).toBe(100);
      const returnedIds = allowedRes.body.items.map((u: any) => u.id);
      expect(returnedIds).toContain(principalAId);
      expect(returnedIds).not.toContain(principalBId);

      for (const item of allowedRes.body.items) {
        expect(Object.keys(item).sort()).toEqual([
          "createdAt",
          "email",
          "firstName",
          "id",
          "isActive",
          "isTwoFactorEnabled",
          "lastName",
          "roleSlugs",
        ]);
      }
    });

    it("GET /api/v1/identity/users: denies user lacking identity.user.read (403 FORBIDDEN_INSUFFICIENT_PERMISSIONS)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const deniedRes = await request(app.getHttpServer())
        .get("/api/v1/identity/users")
        .set("Authorization", `Bearer ${teacherAToken}`);
      expect(deniedRes.status).toBe(403);
      expect(deniedRes.body.code).toBe("FORBIDDEN_INSUFFICIENT_PERMISSIONS");
    });

    it("GET /api/v1/identity/users: rejects custom role holding only identity.user.read without 2FA (403 TWO_FACTOR_REQUIRED)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const viewerRoleRes = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Directory Viewer Only",
          slug: `dir-viewer-only-${Date.now()}`,
          permissionCodes: ["identity.user.read"],
        })
        .expect(201);

      const no2FaUserId = uuidv7();
      await prisma.user.create({
        data: {
          id: no2FaUserId,
          schoolId: schoolAId,
          email: `no2fa-viewer-${Date.now()}@alpha.com`,
          firstName: "NoTwoFa",
          lastName: "Viewer",
          isActive: true,
          isTwoFactorEnabled: false,
        },
      });
      await prisma.userRole.create({
        data: { schoolId: schoolAId, userId: no2FaUserId, roleId: viewerRoleRes.body.id },
      });
      const no2FaSess = await tokenService.createAccessToken({
        userId: no2FaUserId,
        schoolId: schoolAId,
        sessionId: `sess-no2fa-${Date.now()}`,
      });

      try {
        const twoFaGateRes = await request(app.getHttpServer())
          .get("/api/v1/identity/users")
          .set("Authorization", `Bearer ${no2FaSess.token}`);
        expect(twoFaGateRes.status).toBe(403);
        expect(twoFaGateRes.body.code).toBe("TWO_FACTOR_REQUIRED");
      } finally {
        await prisma.userRole.deleteMany({ where: { schoolId: schoolAId, userId: no2FaUserId } });
        await prisma.user.deleteMany({ where: { id: no2FaUserId } });
        await prisma.rolePermission.deleteMany({
          where: { schoolId: schoolAId, roleId: viewerRoleRes.body.id },
        });
        await prisma.role.deleteMany({ where: { id: viewerRoleRes.body.id } });
      }
    });

    it("GET /api/v1/identity/users: supports mixed-case search and escapes SQL LIKE %, _, and \\", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const tag = Date.now();
      const pctId = uuidv7();
      const underId = uuidv7();
      const slashId = uuidv7();
      const caseId = uuidv7();

      await prisma.user.createMany({
        data: [
          {
            id: pctId,
            schoolId: schoolAId,
            email: `pct-${tag}@alpha.com`,
            firstName: "100%Literal",
            lastName: "Search",
            isActive: true,
          },
          {
            id: underId,
            schoolId: schoolAId,
            email: `under-${tag}@alpha.com`,
            firstName: "under_score_literal",
            lastName: "Search",
            isActive: true,
          },
          {
            id: slashId,
            schoolId: schoolAId,
            email: `slash-${tag}@alpha.com`,
            firstName: "back\\slash\\literal",
            lastName: "Search",
            isActive: true,
          },
          {
            id: caseId,
            schoolId: schoolAId,
            email: `mixedcase-${tag}@alpha.com`,
            firstName: "MixedCaseAlpha",
            lastName: "Person",
            isActive: true,
          },
        ],
      });

      try {
        const pctRes = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent("100%")}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(pctRes.body.items.map((u: any) => u.id)).toEqual([pctId]);

        const underRes = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent("under_score")}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(underRes.body.items.map((u: any) => u.id)).toEqual([underId]);

        const slashRes = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent("back\\slash")}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(slashRes.body.items.map((u: any) => u.id)).toEqual([slashId]);

        const mixedRes = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent("mIxEdCaSeAlPhA")}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(mixedRes.body.items.map((u: any) => u.id)).toEqual([caseId]);
      } finally {
        await prisma.user.deleteMany({
          where: { id: { in: [pctId, underId, slashId, caseId] } },
        });
      }
    });

    it("GET /api/v1/identity/users: paginates deterministically across 3 pages with consistent total and no gaps or duplicates", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const tag = Date.now();
      const extraUserIds = [uuidv7(), uuidv7(), uuidv7(), uuidv7(), uuidv7()];
      await prisma.user.createMany({
        data: extraUserIds.map((id, i) => ({
          id,
          schoolId: schoolAId,
          email: `page3-${i}-${tag}@alpha.com`,
          firstName: `PageUser${i}`,
          lastName: `Batch${tag}`,
          isActive: i % 2 === 0,
          createdAt: new Date(Date.UTC(2026, 11, 17, 10, 0, i)),
        })),
      });

      try {
        const [p1, p2, p3] = await Promise.all([
          request(app.getHttpServer())
            .get("/api/v1/identity/users?page=1&limit=2")
            .set("Authorization", `Bearer ${principalAToken}`)
            .expect(200),
          request(app.getHttpServer())
            .get("/api/v1/identity/users?page=2&limit=2")
            .set("Authorization", `Bearer ${principalAToken}`)
            .expect(200),
          request(app.getHttpServer())
            .get("/api/v1/identity/users?page=3&limit=2")
            .set("Authorization", `Bearer ${principalAToken}`)
            .expect(200),
        ]);

        expect(p1.body.total).toBeGreaterThanOrEqual(5);
        expect(p2.body.total).toBe(p1.body.total);
        expect(p3.body.total).toBe(p1.body.total);
        expect(p1.body.items).toHaveLength(2);
        expect(p2.body.items).toHaveLength(2);
        expect(p3.body.items.length).toBeGreaterThanOrEqual(1);

        const combinedIds = [
          ...p1.body.items.map((u: any) => u.id),
          ...p2.body.items.map((u: any) => u.id),
          ...p3.body.items.map((u: any) => u.id),
        ];
        expect(new Set(combinedIds).size).toBe(combinedIds.length);
      } finally {
        await prisma.user.deleteMany({ where: { id: { in: extraUserIds } } });
      }
    });

    it("GET /api/v1/identity/users & assignRole: excludes soft-deleted users/roles, lists inactive users, and blocks assigning to deactivated user (400)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const tag = Date.now();
      const activeUserId = uuidv7();
      const inactiveUserId = uuidv7();
      const softDeletedUserId = uuidv7();
      const softDeletedRole = await prisma.role.create({
        data: {
          schoolId: schoolAId,
          name: "Legacy Role",
          slug: `legacy-role-${tag}`,
          isSystem: false,
          deletedAt: new Date(),
        },
      });
      const activeRole = await prisma.role.create({
        data: {
          schoolId: schoolAId,
          name: "Active Extra",
          slug: `active-extra-${tag}`,
          isSystem: false,
        },
      });

      await prisma.user.createMany({
        data: [
          {
            id: activeUserId,
            schoolId: schoolAId,
            email: `targetactive_${tag}@alpha.com`,
            firstName: "ActiveTarget",
            lastName: "Tester",
            isActive: true,
          },
          {
            id: inactiveUserId,
            schoolId: schoolAId,
            email: `inactive_${tag}@alpha.com`,
            firstName: "PlainName",
            lastName: "Inactive",
            isActive: false,
          },
          {
            id: softDeletedUserId,
            schoolId: schoolAId,
            email: `deleted_${tag}@alpha.com`,
            firstName: `Deleted_${tag}`,
            lastName: "Gone",
            isActive: true,
            deletedAt: new Date(),
          },
        ],
      });

      const schoolUpdatePerm = await prisma.permission.findFirst({
        where: { code: "tenancy.school.update" },
      });
      if (schoolUpdatePerm) {
        await prisma.rolePermission.create({
          data: {
            schoolId: schoolAId,
            roleId: softDeletedRole.id,
            permissionId: schoolUpdatePerm.id,
          },
        });
      }

      await prisma.userRole.createMany({
        data: [
          { schoolId: schoolAId, userId: activeUserId, roleId: softDeletedRole.id },
          { schoolId: schoolAId, userId: activeUserId, roleId: activeRole.id },
        ],
      });

      try {
        const activeLookup = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent(`targetactive_${tag}`)}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(activeLookup.body.total).toBe(1);
        expect(activeLookup.body.items[0].roleSlugs).toEqual([`active-extra-${tag}`]);

        const perms = await roleService.getEffectivePermissions(schoolAId, activeUserId);
        expect(perms).not.toContain("tenancy.school.update");

        const deletedLookup = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent(`deleted_${tag}`)}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(deletedLookup.body.total).toBe(0);

        const inactiveLookup = await request(app.getHttpServer())
          .get(`/api/v1/identity/users?search=${encodeURIComponent(`inactive_${tag}`)}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(inactiveLookup.body.total).toBe(1);
        expect(inactiveLookup.body.items[0].isActive).toBe(false);

        const assignInactiveRes = await request(app.getHttpServer())
          .post("/api/v1/identity/roles/assign")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ userId: inactiveUserId, roleId: activeRole.id });
        expect(assignInactiveRes.status).toBe(400);
      } finally {
        await prisma.userRole.deleteMany({
          where: { schoolId: schoolAId, userId: { in: [activeUserId, inactiveUserId] } },
        });
        await prisma.rolePermission.deleteMany({
          where: { schoolId: schoolAId, roleId: softDeletedRole.id },
        });
        await prisma.user.deleteMany({
          where: { id: { in: [activeUserId, inactiveUserId, softDeletedUserId] } },
        });
        await prisma.role.deleteMany({
          where: { id: { in: [softDeletedRole.id, activeRole.id] } },
        });
      }
    });

    it("PUT /api/v1/identity/roles/:id: expectedUpdatedAt rejects stale (409 CONFLICT), accepts matching/omitted (200), and resolves concurrent updates to [200, 409]", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const created = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Concurrent Role",
          slug: `concurrent-${Date.now()}`,
          permissionCodes: ["identity.role.read"],
        })
        .expect(201);

      const roleId = created.body.id;

      try {
        const detailRes = await request(app.getHttpServer())
          .get(`/api/v1/identity/roles/${roleId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        const initialUpdatedAt = detailRes.body.updatedAt;
        expect(typeof initialUpdatedAt).toBe("string");

        const staleRes = await request(app.getHttpServer())
          .put(`/api/v1/identity/roles/${roleId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({
            name: "Should Fail Stale",
            expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
          });
        expect(staleRes.status).toBe(409);
        expect(staleRes.body.code).toBe("CONFLICT");

        if (!app.getHttpServer().listening) {
          await app.listen(0, "127.0.0.1");
        }
        const [resA, resB] = await Promise.all([
          request(app.getHttpServer())
            .put(`/api/v1/identity/roles/${roleId}`)
            .set("Authorization", `Bearer ${principalAToken}`)
            .send({ name: "Concurrent Update A", expectedUpdatedAt: initialUpdatedAt }),
          request(app.getHttpServer())
            .put(`/api/v1/identity/roles/${roleId}`)
            .set("Authorization", `Bearer ${principalAToken}`)
            .send({ name: "Concurrent Update B", expectedUpdatedAt: initialUpdatedAt }),
        ]);
        const statuses = [resA.status, resB.status].sort((a, b) => a - b);
        expect(statuses).toEqual([200, 409]);

        const latestDetail = await request(app.getHttpServer())
          .get(`/api/v1/identity/roles/${roleId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        await request(app.getHttpServer())
          .put(`/api/v1/identity/roles/${roleId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ name: "Matching Update", expectedUpdatedAt: latestDetail.body.updatedAt })
          .expect(200);
        await request(app.getHttpServer())
          .put(`/api/v1/identity/roles/${roleId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ name: "Omitted Lock Update" })
          .expect(200);
      } finally {
        await prisma.rolePermission.deleteMany({ where: { schoolId: schoolAId, roleId } });
        await prisma.role.deleteMany({ where: { id: roleId } });
      }
    });

    it("non-UUID roleId: returns 404 NOT_FOUND on GET/PUT/DELETE/clone and 400 VALIDATION_ERROR on assign/unassign (never 500)", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const [getRes, cloneRes, putRes, deleteRes, assignRes, unassignRes] = await Promise.all([
        request(app.getHttpServer())
          .get("/api/v1/identity/roles/not-a-uuid")
          .set("Authorization", `Bearer ${principalAToken}`),
        request(app.getHttpServer())
          .post("/api/v1/identity/roles/not-a-uuid/clone")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ name: "Clone", slug: "clone-non-uuid" }),
        request(app.getHttpServer())
          .put("/api/v1/identity/roles/not-a-uuid")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ name: "Update Non UUID" }),
        request(app.getHttpServer())
          .delete("/api/v1/identity/roles/not-a-uuid")
          .set("Authorization", `Bearer ${principalAToken}`),
        request(app.getHttpServer())
          .post("/api/v1/identity/roles/assign")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ userId: teacherAId, roleId: "not-a-uuid" }),
        request(app.getHttpServer())
          .post("/api/v1/identity/roles/unassign")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ userId: teacherAId, roleId: "not-a-uuid" }),
      ]);

      expect(getRes.status).toBe(404);
      expect(getRes.body.code).toBe("NOT_FOUND");
      expect(cloneRes.status).toBe(404);
      expect(cloneRes.body.code).toBe("NOT_FOUND");
      expect(putRes.status).toBe(404);
      expect(putRes.body.code).toBe("NOT_FOUND");
      expect(deleteRes.status).toBe(404);
      expect(deleteRes.body.code).toBe("NOT_FOUND");
      expect(assignRes.status).toBe(400);
      expect(assignRes.body.code).toBe("VALIDATION_ERROR");
      expect(unassignRes.status).toBe(400);
      expect(unassignRes.body.code).toBe("VALIDATION_ERROR");

      // Direct service calls with non-UUID roleId also throw 404 NotFoundException rather than 500
      await expect(
        roleService.assignRole(schoolAId, principalAId, {
          userId: teacherAId,
          roleId: "not-a-uuid",
        }),
      ).rejects.toThrow("Role not found");
      await expect(
        roleService.unassignRole(schoolAId, principalAId, {
          userId: teacherAId,
          roleId: "not-a-uuid",
        }),
      ).rejects.toThrow("Role not found");
    });

    it("concurrent lock order: 20 iterations of (updateRole vs unassignRole) and (deactivateUser vs updateRole) never 500 or emit 40P01 deadlock", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const tag = Date.now();
      const created = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Lock Order Role",
          slug: `lock-order-${tag}`,
          permissionCodes: ["identity.role.read"],
        })
        .expect(201);
      const roleId = created.body.id;

      const tempUserId = uuidv7();
      await prisma.user.create({
        data: {
          id: tempUserId,
          schoolId: schoolAId,
          email: `lock-loop-${tag}@alpha.com`,
          firstName: "Lock",
          lastName: "Tester",
          isActive: true,
        },
      });

      await prisma.userRole.create({
        data: { schoolId: schoolAId, userId: teacherAId, roleId },
      });

      const logStartIdx = capturedLogs.length;
      const allowedStatuses = new Set([200, 400, 403, 409]);

      try {
        if (!app.getHttpServer().listening) {
          await app.listen(0, "127.0.0.1");
        }

        for (let i = 0; i < 20; i++) {
          await prisma.userRole.upsert({
            where: {
              schoolId_userId_roleId: {
                schoolId: schoolAId,
                userId: teacherAId,
                roleId,
              },
            },
            update: {},
            create: { schoolId: schoolAId, userId: teacherAId, roleId },
          });
          await prisma.user.update({
            where: { id: tempUserId },
            data: { isActive: true },
          });

          const [updateRes1, unassignRes, updateRes2, deactivateRes] = await Promise.all([
            request(app.getHttpServer())
              .put(`/api/v1/identity/roles/${roleId}`)
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({
                name: `Lock Order Unassign ${i}`,
                permissionCodes: ["identity.role.read"],
              }),
            request(app.getHttpServer())
              .post("/api/v1/identity/roles/unassign")
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({ userId: teacherAId, roleId }),
            request(app.getHttpServer())
              .put(`/api/v1/identity/roles/${roleId}`)
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({
                name: `Lock Order Deactivate ${i}`,
                permissionCodes: ["identity.role.read"],
              }),
            request(app.getHttpServer())
              .post(`/api/v1/identity/users/${tempUserId}/deactivate`)
              .set("Authorization", `Bearer ${principalAToken}`),
          ]);

          for (const res of [updateRes1, unassignRes, updateRes2, deactivateRes]) {
            expect(res.status).not.toBe(500);
            expect(allowedStatuses.has(res.status)).toBe(true);
            expect(JSON.stringify(res.body)).not.toContain("40P01");
          }
        }

        const recentLogs = capturedLogs.slice(logStartIdx).join("\n");
        expect(recentLogs).not.toContain("40P01");
        expect(recentLogs.toLowerCase()).not.toContain("deadlock detected");
      } finally {
        await prisma.userRole.deleteMany({ where: { schoolId: schoolAId, roleId } });
        await prisma.user.deleteMany({ where: { id: tempUserId } });
        await prisma.rolePermission.deleteMany({ where: { schoolId: schoolAId, roleId } });
        await prisma.role.deleteMany({ where: { id: roleId } });
      }
    }, 30000);

    it("Identity DTOs: preserves 400 VALIDATION_ERROR invalidParams parity, omits id/createdAt on permissions catalog, includes updatedAt on roles list, and matches non-enumerating invite responses", async () => {
      if (!dbAvailable) {
        if (process.env.CI) throw new Error("Database is required in CI");
        return;
      }

      const tag = Date.now();
      const created = await request(app.getHttpServer())
        .post("/api/v1/identity/roles")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          name: "Parity Role",
          slug: `parity-${tag}`,
          permissionCodes: ["identity.role.read"],
        })
        .expect(201);
      const roleId = created.body.id;

      try {
        // 1. Permissions catalog & roles list shapes
        const permsRes = await request(app.getHttpServer())
          .get("/api/v1/identity/permissions")
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(Object.keys(permsRes.body[0]).sort()).toEqual(["code", "description", "module"]);

        const rolesRes = await request(app.getHttpServer())
          .get("/api/v1/identity/roles")
          .set("Authorization", `Bearer ${principalAToken}`)
          .expect(200);
        expect(typeof rolesRes.body[0].updatedAt).toBe("string");

        // 2. Staff invite non-enumeration: identical keys and message for existing vs new email
        const teacherRole = rolesRes.body.find((r: any) => r.slug === "teacher");
        const existingEmailRes = await request(app.getHttpServer())
          .post("/api/v1/identity/invites")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ roleId: teacherRole.id, email: "teacher@alpha.com" })
          .expect(201);
        const newEmailRes = await request(app.getHttpServer())
          .post("/api/v1/identity/invites")
          .set("Authorization", `Bearer ${principalAToken}`)
          .send({ roleId: teacherRole.id, email: `brand-new-${tag}@alpha.com` })
          .expect(201);

        expect(Object.keys(existingEmailRes.body).sort()).toEqual([
          "email",
          "expiresAt",
          "message",
        ]);
        expect(Object.keys(newEmailRes.body).sort()).toEqual(["email", "expiresAt", "message"]);
        expect(newEmailRes.body.message).toBe(existingEmailRes.body.message);
        expect(existingEmailRes.body.message).toBe(
          "If eligible, an invitation has been dispatched.",
        );

        // 3. Validation parity assertions (400, VALIDATION_ERROR, invalidParams)
        const invalidCalls = [
          () =>
            request(app.getHttpServer())
              .post("/api/v1/identity/roles")
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({ name: "A", slug: "INVALID SLUG", permissionCodes: [] }),
          () =>
            request(app.getHttpServer())
              .put(`/api/v1/identity/roles/${roleId}`)
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({ name: "A", expectedUpdatedAt: "not-a-date" }),
          () =>
            request(app.getHttpServer())
              .post("/api/v1/identity/roles/assign")
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({ userId: "bad-uuid", roleId: "bad-uuid" }),
          () =>
            request(app.getHttpServer())
              .get("/api/v1/identity/users?limit=500")
              .set("Authorization", `Bearer ${principalAToken}`),
          () =>
            request(app.getHttpServer())
              .post("/api/v1/identity/invites")
              .set("Authorization", `Bearer ${principalAToken}`)
              .send({ roleId: "bad-uuid", email: "not-an-email" }),
        ];

        for (const makeReq of invalidCalls) {
          const invalidRes = await makeReq();
          expect(invalidRes.status).toBe(400);
          expect(invalidRes.body.code).toBe("VALIDATION_ERROR");
          expect(invalidRes.body.detail).toBe("Validation failed");
          expect(Array.isArray(invalidRes.body.invalidParams)).toBe(true);
          expect(invalidRes.body.invalidParams.length).toBeGreaterThan(0);
          expect(invalidRes.body.invalidParams[0]).toEqual({
            name: expect.any(String),
            reason: expect.any(String),
          });
        }
      } finally {
        await prisma.schoolInvite.deleteMany({ where: { schoolId: schoolAId } });
        await prisma.rolePermission.deleteMany({ where: { schoolId: schoolAId, roleId } });
        await prisma.role.deleteMany({ where: { id: roleId } });
      }
    });
  });
});
