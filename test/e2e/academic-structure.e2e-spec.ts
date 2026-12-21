import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";

jest.setTimeout(45000);

describe("Phase 15a: Academic Structure E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let redisService: RedisService;
  let dbAvailable = false;

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const teacherA1Id = uuidv7();
  const teacherA2Id = uuidv7();
  const studentAId = uuidv7();
  const librarianAId = uuidv7();
  const yearAdminNo2FaId = uuidv7();
  const principalBId = uuidv7();

  let principalAToken: string;
  let teacherAToken: string;
  let studentAToken: string;
  let librarianAToken: string;
  let yearAdminNo2FaToken: string;
  let principalBToken: string;

  const rawPassword = "Password12345!";

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ trustProxy: true }),
    );
    app.setGlobalPrefix("/api/v1");
    await app.register(fastifyCookie);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    prisma = moduleFixture.get(PrismaService);
    roleService = moduleFixture.get(RoleService);
    tokenService = moduleFixture.get(TokenService);
    redisService = moduleFixture.get(RedisService);

    try {
      await prisma.$queryRaw`SELECT 1`;
      dbAvailable = true;
    } catch {
      if (process.env.CI) {
        throw new Error("PostgreSQL database connection is required in CI environment");
      }
      return;
    }

    await roleService.seedGlobalPermissions();
    const passwordHash = await argon2.hash(rawPassword, { type: argon2.argon2id });

    await prisma.school.createMany({
      data: [
        { id: schoolAId, name: "Academic School A", slug: `acad-a-${schoolAId.slice(0, 8)}` },
        { id: schoolBId, name: "Academic School B", slug: `acad-b-${schoolBId.slice(0, 8)}` },
      ],
    });

    await roleService.seedBuiltInRolesForSchool(schoolAId);
    await roleService.seedBuiltInRolesForSchool(schoolBId);

    const yearAdminRoleId = uuidv7();
    await prisma.withTenant(schoolAId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId: schoolAId } });
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));

      const academicYearPerm = await tx.permission.findUniqueOrThrow({
        where: { code: "academic.year.manage" },
      });
      await tx.role.create({
        data: {
          id: yearAdminRoleId,
          schoolId: schoolAId,
          name: "Year Manager",
          slug: "year_manager",
          isSystem: false,
        },
      });
      await tx.rolePermission.create({
        data: {
          schoolId: schoolAId,
          roleId: yearAdminRoleId,
          permissionId: academicYearPerm.id,
        },
      });

      const usersToCreate = [
        {
          id: principalAId,
          email: "principal-a@acad.test",
          firstName: "Priya",
          lastName: "Principal",
          isTwoFactorEnabled: true,
          roleId: roleBySlug.get("principal")!,
        },
        {
          id: teacherA1Id,
          email: "teacher-a1@acad.test",
          firstName: "Ravi",
          lastName: "Teacher",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("teacher")!,
        },
        {
          id: teacherA2Id,
          email: "teacher-a2@acad.test",
          firstName: "Ananya",
          lastName: "Backup",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("teacher")!,
        },
        {
          id: studentAId,
          email: "student-a@acad.test",
          firstName: "Kabir",
          lastName: "Student",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("student")!,
        },
        {
          id: librarianAId,
          email: "librarian-a@acad.test",
          firstName: "Lata",
          lastName: "Librarian",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("librarian")!,
        },
        {
          id: yearAdminNo2FaId,
          email: "year-mgr@acad.test",
          firstName: "Yash",
          lastName: "Manager",
          isTwoFactorEnabled: false,
          roleId: yearAdminRoleId,
        },
      ];

      for (const u of usersToCreate) {
        await tx.user.create({
          data: {
            id: u.id,
            schoolId: schoolAId,
            email: u.email,
            passwordHash,
            firstName: u.firstName,
            lastName: u.lastName,
            isActive: true,
            isTwoFactorEnabled: u.isTwoFactorEnabled,
            emailVerifiedAt: new Date(),
          },
        });
        await tx.userRole.create({
          data: { schoolId: schoolAId, userId: u.id, roleId: u.roleId },
        });
      }
    });

    await prisma.withTenant(schoolBId, async (tx) => {
      const principalRole = await tx.role.findFirstOrThrow({
        where: { schoolId: schoolBId, slug: "principal" },
      });
      await tx.user.create({
        data: {
          id: principalBId,
          schoolId: schoolBId,
          email: "principal-b@acad.test",
          passwordHash,
          firstName: "Bala",
          lastName: "Principal",
          isActive: true,
          isTwoFactorEnabled: true,
          emailVerifiedAt: new Date(),
        },
      });
      await tx.userRole.create({
        data: { schoolId: schoolBId, userId: principalBId, roleId: principalRole.id },
      });
    });

    const sign = async (userId: string, schoolId: string) => {
      const { token } = await tokenService.createAccessToken({
        userId,
        schoolId,
        sessionId: uuidv7(),
      });
      return token;
    };

    principalAToken = await sign(principalAId, schoolAId);
    teacherAToken = await sign(teacherA1Id, schoolAId);
    studentAToken = await sign(studentAId, schoolAId);
    librarianAToken = await sign(librarianAId, schoolAId);
    yearAdminNo2FaToken = await sign(yearAdminNo2FaId, schoolAId);
    principalBToken = await sign(principalBId, schoolBId);
  });

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.school.deleteMany({
        where: { id: { in: [schoolAId, schoolBId] } },
      });
    }
    await redisService.onModuleDestroy();
    await app?.close();
  });

  it("enforces permission matrix, non-sensitive academic.* 2FA exemption, and teacher email privacy", async () => {
    if (!dbAvailable) return;

    // Librarian lacks academic.class.read and academic.year.manage -> 403
    const libRes = await request(app.getHttpServer())
      .get("/api/v1/academic/years")
      .set("Authorization", `Bearer ${librarianAToken}`);
    expect(libRes.status).toBe(403);
    expect(libRes.body.code).toBe("FORBIDDEN_INSUFFICIENT_PERMISSIONS");

    // Student & Teacher can read years (for year switcher)
    const studRes = await request(app.getHttpServer())
      .get("/api/v1/academic/years")
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(studRes.status).toBe(200);

    // Custom role with ONLY academic.year.manage and NO 2FA is NOT blocked by TWO_FACTOR_REQUIRED
    const no2FaYearRes = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${yearAdminNo2FaToken}`)
      .send({
        name: "Calendar 2025",
        startDate: "2025-01-01",
        endDate: "2025-12-31",
        isCurrent: false,
      });
    expect(no2FaYearRes.status).toBe(201);

    // Student/Teacher cannot access GET /academic/teachers (email picker)
    const tListStudent = await request(app.getHttpServer())
      .get("/api/v1/academic/teachers")
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(tListStudent.status).toBe(403);
    const tListTeacher = await request(app.getHttpServer())
      .get("/api/v1/academic/teachers")
      .set("Authorization", `Bearer ${teacherAToken}`);
    expect(tListTeacher.status).toBe(403);

    // Principal can access GET /academic/teachers
    const tListPrincipal = await request(app.getHttpServer())
      .get("/api/v1/academic/teachers")
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(tListPrincipal.status).toBe(200);
    expect(tListPrincipal.body.length).toBeGreaterThanOrEqual(2);
  });

  it("handles full academic CRUD, validation errors, duplicates, delete guards, audit logs, and teacher status transitions", async () => {
    if (!dbAvailable) return;

    // 1. Create active April-March year + invalid date range -> 400 VALIDATION_ERROR
    const badYear = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Bad", startDate: "2026-05-01", endDate: "2026-04-01" });
    expect(badYear.status).toBe(400);
    expect(badYear.body.code).toBe("VALIDATION_ERROR");

    const y1 = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        name: "AY 2026-27",
        startDate: "2026-04-01",
        endDate: "2027-03-31",
        isCurrent: true,
      });
    expect(y1.status).toBe(201);
    const year1Id = y1.body.id as string;

    // Duplicate year name -> 409 CONFLICT
    const dupYear = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "AY 2026-27", startDate: "2026-04-01", endDate: "2027-03-31" });
    expect(dupYear.status).toBe(409);
    expect(dupYear.body.code).toBe("CONFLICT");

    // 2. Terms: overlap -> 400 VALIDATION_ERROR; valid -> 201
    const term1 = await request(app.getHttpServer())
      .post(`/api/v1/academic/years/${year1Id}/terms`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Term 1", startDate: "2026-04-01", endDate: "2026-09-30", sortOrder: 1 });
    expect(term1.status).toBe(201);

    const overlapTerm = await request(app.getHttpServer())
      .post(`/api/v1/academic/years/${year1Id}/terms`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Term 1b", startDate: "2026-09-15", endDate: "2026-12-31", sortOrder: 2 });
    expect(overlapTerm.status).toBe(400);
    expect(overlapTerm.body.code).toBe("VALIDATION_ERROR");

    // 3. Class, Section (VIII-A), Subject, SectionSubject
    const cls = await request(app.getHttpServer())
      .post("/api/v1/academic/classes")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "VIII", code: "8", sortOrder: 8 });
    expect(cls.status).toBe(201);
    const classId = cls.body.id as string;

    const sec = await request(app.getHttpServer())
      .post("/api/v1/academic/sections")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: year1Id,
        classId,
        name: "A",
        capacity: 40,
        classTeacherUserId: teacherA1Id,
      });
    expect(sec.status).toBe(201);
    expect(sec.body.displayName).toBe("VIII-A");
    expect(sec.body.classTeacher).toEqual({
      id: teacherA1Id,
      firstName: "Ravi",
      lastName: "Teacher",
      isAvailable: true,
      unavailableReason: null,
    });
    expect(sec.body.classTeacher.email).toBeUndefined();
    const sectionId = sec.body.id as string;

    const subj = await request(app.getHttpServer())
      .post("/api/v1/academic/subjects")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Mathematics", code: "MATH", isElective: false });
    expect(subj.status).toBe(201);
    const subjectId = subj.body.id as string;

    const link = await request(app.getHttpServer())
      .post(`/api/v1/academic/sections/${sectionId}/subjects`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ subjectId, teacherUserId: teacherA1Id });
    expect(link.status).toBe(201);
    expect(link.body.teacher.email).toBeUndefined();
    const linkId = link.body.id as string;

    // 4. Student reads sections & section-subjects without seeing teacher email
    const studSec = await request(app.getHttpServer())
      .get(`/api/v1/academic/sections?academicYearId=${year1Id}`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(studSec.status).toBe(200);
    expect(JSON.stringify(studSec.body)).not.toContain("teacher-a1@acad.test");

    // 5. Deactivate teacherA1 -> shows unavailableReason: "inactive"; reassign to teacherA2
    await prisma.withTenant(schoolAId, async (tx) => {
      await tx.user.update({ where: { id: teacherA1Id }, data: { isActive: false } });
    });
    const afterDeactivate = await request(app.getHttpServer())
      .get(`/api/v1/academic/sections?academicYearId=${year1Id}`)
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(afterDeactivate.body[0].classTeacher).toMatchObject({
      id: teacherA1Id,
      isAvailable: false,
      unavailableReason: "inactive",
    });

    const reassigned = await request(app.getHttpServer())
      .put(`/api/v1/academic/sections/${sectionId}/teacher`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ teacherUserId: teacherA2Id });
    expect(reassigned.status).toBe(200);
    expect(reassigned.body.classTeacher).toMatchObject({
      id: teacherA2Id,
      isAvailable: true,
      unavailableReason: null,
    });

    // Restore teacherA1 active for later checks
    await prisma.withTenant(schoolAId, async (tx) => {
      await tx.user.update({ where: { id: teacherA1Id }, data: { isActive: true } });
    });

    // 6. Delete guards: 409 STRUCTURE_IN_USE
    const delActiveYear = await request(app.getHttpServer())
      .delete(`/api/v1/academic/years/${year1Id}`)
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(delActiveYear.status).toBe(409);
    expect(delActiveYear.body.code).toBe("STRUCTURE_IN_USE");

    const delClass = await request(app.getHttpServer())
      .delete(`/api/v1/academic/classes/${classId}`)
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(delClass.status).toBe(409);
    expect(delClass.body.code).toBe("STRUCTURE_IN_USE");

    const delSec = await request(app.getHttpServer())
      .delete(`/api/v1/academic/sections/${sectionId}`)
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(delSec.status).toBe(409);
    expect(delSec.body.code).toBe("STRUCTURE_IN_USE");

    const delSubj = await request(app.getHttpServer())
      .delete(`/api/v1/academic/subjects/${subjectId}`)
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(delSubj.status).toBe(409);
    expect(delSubj.body.code).toBe("STRUCTURE_IN_USE");

    // 7. Unlink, delete section/class/subject, verify soft-deleted code can be reused
    expect(
      (
        await request(app.getHttpServer())
          .delete(`/api/v1/academic/section-subjects/${linkId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app.getHttpServer())
          .delete(`/api/v1/academic/sections/${sectionId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app.getHttpServer())
          .delete(`/api/v1/academic/classes/${classId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app.getHttpServer())
          .delete(`/api/v1/academic/subjects/${subjectId}`)
          .set("Authorization", `Bearer ${principalAToken}`)
      ).status,
    ).toBe(200);

    const recreatedSubj = await request(app.getHttpServer())
      .post("/api/v1/academic/subjects")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Mathematics", code: "MATH", isElective: false });
    expect(recreatedSubj.status).toBe(201);

    // 8. Verify audit logs recorded for academic mutations
    const auditActions = await prisma.withTenant(schoolAId, async (tx) =>
      tx.auditLog.findMany({
        where: {
          schoolId: schoolAId,
          action: {
            in: [
              "ACADEMIC_YEAR_CREATE",
              "TERM_CREATE",
              "CLASS_CREATE",
              "SECTION_CREATE",
              "SECTION_TEACHER_ASSIGN",
              "SUBJECT_CREATE",
              "SECTION_SUBJECT_CREATE",
              "SECTION_SUBJECT_DELETE",
              "SECTION_DELETE",
              "CLASS_DELETE",
              "SUBJECT_DELETE",
            ],
          },
        },
        select: { action: true },
      }),
    );
    const seen = new Set(auditActions.map((a) => a.action));
    expect(seen.size).toBe(11);
  });

  it("enforces concurrent one-active-year (200/409) and concurrent delete-parent vs create-child zero-orphan", async () => {
    if (!dbAvailable) return;

    const yA = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Race Year A", startDate: "2028-04-01", endDate: "2029-03-31" });
    const yB = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Race Year B", startDate: "2029-04-01", endDate: "2030-03-31" });
    expect(yA.status).toBe(201);
    expect(yB.status).toBe(201);

    // Deterministic barrier: hold FOR UPDATE on current active year so both HTTP activations
    // enter their transactions and read the same currentActive before either commits.
    const initialActive = await prisma.withTenant(schoolAId, async (tx) =>
      tx.academicYear.findFirstOrThrow({
        where: { schoolId: schoolAId, isCurrent: true, deletedAt: null },
        select: { id: true },
      }),
    );

    let actA!: request.Response;
    let actB!: request.Response;
    await prisma.withTenant(schoolAId, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM academic_years WHERE id = ${initialActive.id}::uuid FOR UPDATE
      `;
      const pA = request(app.getHttpServer())
        .post(`/api/v1/academic/years/${yA.body.id}/activate`)
        .set("Authorization", `Bearer ${principalAToken}`);
      const pB = request(app.getHttpServer())
        .post(`/api/v1/academic/years/${yB.body.id}/activate`)
        .set("Authorization", `Bearer ${principalAToken}`);
      await new Promise((r) => setTimeout(r, 150));
      setTimeout(() => {
        // Released as soon as withTenant callback returns below
      }, 0);
      // Release lock after both requests are queued on FOR UPDATE
      void Promise.all([pA, pB]).then(([rA, rB]) => {
        actA = rA;
        actB = rB;
      });
    });

    // Wait for both responses after barrier transaction commits
    for (let i = 0; i < 50 && (!actA || !actB); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const statuses = [actA.status, actB.status].sort();
    expect(statuses).toEqual([200, 409]);

    const activeYears = await prisma.withTenant(schoolAId, async (tx) =>
      tx.academicYear.findMany({
        where: { schoolId: schoolAId, isCurrent: true, deletedAt: null },
      }),
    );
    expect(activeYears).toHaveLength(1);

    // Concurrent delete-class vs create-section leaves zero orphans
    const raceClass = await request(app.getHttpServer())
      .post("/api/v1/academic/classes")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Race Class", sortOrder: 99 });
    expect(raceClass.status).toBe(201);
    const raceClassId = raceClass.body.id as string;

    const [delRes, createSecRes] = await Promise.all([
      request(app.getHttpServer())
        .delete(`/api/v1/academic/classes/${raceClassId}`)
        .set("Authorization", `Bearer ${principalAToken}`),
      request(app.getHttpServer())
        .post("/api/v1/academic/sections")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          academicYearId: activeYears[0]!.id,
          classId: raceClassId,
          name: "Z",
        }),
    ]);

    expect([200, 409]).toContain(delRes.status);
    expect([201, 404]).toContain(createSecRes.status);

    const orphanCount = await prisma.withTenant(schoolAId, async (tx) =>
      tx.section.count({
        where: {
          schoolId: schoolAId,
          classId: raceClassId,
          deletedAt: null,
          schoolClass: { deletedAt: { not: null } },
        },
      }),
    );
    expect(orphanCount).toBe(0);
  });

  it("blocks cross-school linking (composite school_id FK + RLS) and returns 0 rows for progresseye_app when unset", async () => {
    if (!dbAvailable) return;

    const yearB = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalBToken}`)
      .send({
        name: "School B 2026-27",
        startDate: "2026-04-01",
        endDate: "2027-03-31",
        isCurrent: true,
      });
    expect(yearB.status).toBe(201);

    // School A cannot read School B terms or link School A class to School B year
    const crossTerms = await request(app.getHttpServer())
      .get(`/api/v1/academic/years/${yearB.body.id}/terms`)
      .set("Authorization", `Bearer ${principalAToken}`);
    expect(crossTerms.status).toBe(404);

    const classA = await request(app.getHttpServer())
      .post("/api/v1/academic/classes")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Cross Test Class", sortOrder: 1 });
    expect(classA.status).toBe(201);

    const crossSection = await request(app.getHttpServer())
      .post("/api/v1/academic/sections")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearB.body.id,
        classId: classA.body.id,
        name: "A",
      });
    expect(crossSection.status).toBe(404);

    // Restricted progresseye_app sees 0 rows when app.current_school_id is unset
    const appSecret = process.env.APP_ROLE_SECRET || "ci_app_secret_token";
    const dbUrl = new URL(process.env.DATABASE_URL!);
    dbUrl.username = "progresseye_app";
    dbUrl.password = appSecret;
    const appPrisma = new PrismaClient({ datasources: { db: { url: dbUrl.toString() } } });
    try {
      const counts = await appPrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_school_id', '', true)`;
        const [y, t, c, s, sub, ss] = await Promise.all([
          tx.academicYear.count(),
          tx.term.count(),
          tx.schoolClass.count(),
          tx.section.count(),
          tx.subject.count(),
          tx.sectionSubject.count(),
        ]);
        return { y, t, c, s, sub, ss };
      });
      expect(counts).toEqual({ y: 0, t: 0, c: 0, s: 0, sub: 0, ss: 0 });
    } finally {
      await appPrisma.$disconnect();
    }
  });
});
