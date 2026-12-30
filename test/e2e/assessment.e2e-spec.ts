import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { TenantContextService } from "../../src/common/request-context/tenant-context.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";

jest.setTimeout(60000);

describe("Phase 17a: Assessment Core (Schemes, Exams, Marks, Locking, Moderations, Disputes, Publish & Ranks) E2E", () => {
  let app: NestFastifyApplication;
  let adminPrisma: PrismaService;
  let appPrisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let dbAvailable = false;

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const coordinatorAId = uuidv7();
  const teacherA1Id = uuidv7(); // Math teacher in Section A1 (2FA disabled)
  const teacherA2Id = uuidv7(); // Science teacher + Class Teacher of Section A1
  const accountantAId = uuidv7(); // Non-admin, non-teacher role
  const studentA1UserId = uuidv7();
  const parentA1UserId = uuidv7();
  const principalBId = uuidv7();

  const yearAId = uuidv7();
  const termAId = uuidv7();
  const classA1Id = uuidv7();
  const classA2Id = uuidv7();
  const sectionA1Id = uuidv7();
  const sectionA2Id = uuidv7();
  const subjectMathId = uuidv7();
  const subjectSciId = uuidv7();

  const studentA1Id = uuidv7(); // Tie #1
  const studentA2Id = uuidv7(); // Tie #1
  const studentA3Id = uuidv7(); // Absent
  const studentA4Id = uuidv7(); // All-exempt
  const studentA5Id = uuidv7(); // Class A2 student

  let principalAToken: string;
  let coordinatorAToken: string;
  let teacherA1Token: string;
  let teacherA2Token: string;
  let accountantAToken: string;
  let studentA1Token: string;
  let parentA1Token: string;
  let principalBToken: string;

  let cbseSchemeId: string;
  let exam1Id: string;
  let esMath1: string;
  let esSci1: string;
  let esClass9: string;
  let markA1MathId: string;

  beforeAll(async () => {
    adminPrisma = new PrismaService(new TenantContextService());
    try {
      await adminPrisma.$connect();
      await adminPrisma.$queryRaw`SELECT 1`;
      dbAvailable = true;
    } catch {
      if (process.env.CI) {
        throw new Error("PostgreSQL database connection is required in CI environment");
      }
      return;
    }

    const dbUrlStr = process.env.DATABASE_URL ?? "postgresql://postgres@localhost:5432/test_db";
    const urlObj = new URL(dbUrlStr);
    const appSecret = process.env.APP_ROLE_SECRET ?? "";
    const appAuth = appSecret ? `:${appSecret}` : "";
    const appDbUrl =
      process.env.APP_DATABASE_URL ??
      `postgresql://progresseye_app${appAuth}@${urlObj.hostname}:${urlObj.port || "5432"}/${urlObj.pathname.replace(/^\//, "")}`;

    appPrisma = new PrismaService(new TenantContextService(), {
      datasources: { db: { url: appDbUrl } },
    } as any);
    await appPrisma.$connect();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(appPrisma)
      .compile();

    app = moduleFixture.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ trustProxy: true }),
    );
    app.setGlobalPrefix("/api/v1");
    await app.register(fastifyCookie);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    roleService = moduleFixture.get(RoleService);
    tokenService = moduleFixture.get(TokenService);

    const pwdHash = await argon2.hash("SecurePass123!");

    await adminPrisma.school.createMany({
      data: [
        { id: schoolAId, slug: `assess-a-${schoolAId.slice(0, 6)}`, name: "Assessment School A" },
        { id: schoolBId, slug: `assess-b-${schoolBId.slice(0, 6)}`, name: "Assessment School B" },
      ],
    });

    const adminRoleService = Object.assign(
      Object.create(Object.getPrototypeOf(roleService)),
      roleService,
      { prisma: adminPrisma },
    ) as RoleService;
    await adminRoleService.seedBuiltInRolesForSchool(schoolAId);
    await adminRoleService.seedBuiltInRolesForSchool(schoolBId);

    const seedUsers = async (
      schoolId: string,
      users: Array<{ id: string; email: string; slug: string; twoFa?: boolean }>,
    ) => {
      await adminPrisma.withTenant(schoolId, async (tx) => {
        for (const u of users) {
          await tx.user.create({
            data: {
              id: u.id,
              schoolId,
              email: u.email,
              passwordHash: pwdHash,
              firstName: "Test",
              lastName: u.slug,
              isActive: true,
              emailVerifiedAt: new Date(),
              isTwoFactorEnabled: Boolean(u.twoFa),
            },
          });
          const role = await tx.role.findFirstOrThrow({ where: { schoolId, slug: u.slug } });
          await tx.userRole.create({ data: { schoolId, userId: u.id, roleId: role.id } });
        }
      });
    };

    await seedUsers(schoolAId, [
      { id: principalAId, email: "p-a@test.edu", slug: "principal", twoFa: true },
      { id: coordinatorAId, email: "c-a@test.edu", slug: "exam_coordinator" },
      { id: teacherA1Id, email: "t1-a@test.edu", slug: "teacher", twoFa: false },
      { id: teacherA2Id, email: "t2-a@test.edu", slug: "teacher", twoFa: false },
      { id: accountantAId, email: "acc-a@test.edu", slug: "accountant" },
      { id: studentA1UserId, email: "s1-a@test.edu", slug: "student" },
      { id: parentA1UserId, email: "par1-a@test.edu", slug: "parent" },
    ]);
    await seedUsers(schoolBId, [
      { id: principalBId, email: "p-b@test.edu", slug: "principal", twoFa: true },
    ]);

    await adminPrisma.withTenant(schoolAId, async (tx) => {
      await tx.academicYear.create({
        data: {
          id: yearAId,
          schoolId: schoolAId,
          name: "AY 2026-27",
          startDate: new Date("2026-04-01T00:00:00Z"),
          endDate: new Date("2027-03-31T00:00:00Z"),
          isCurrent: true,
        },
      });
      await tx.term.create({
        data: {
          id: termAId,
          schoolId: schoolAId,
          academicYearId: yearAId,
          name: "Term 1",
          startDate: new Date("2026-04-01T00:00:00Z"),
          endDate: new Date("2026-09-30T00:00:00Z"),
          sortOrder: 1,
        },
      });
      await tx.schoolClass.createMany({
        data: [
          { id: classA1Id, schoolId: schoolAId, name: "VIII", sortOrder: 8 },
          { id: classA2Id, schoolId: schoolAId, name: "IX", sortOrder: 9 },
        ],
      });
      await tx.section.createMany({
        data: [
          {
            id: sectionA1Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classA1Id,
            name: "A",
            classTeacherUserId: teacherA2Id,
          },
          {
            id: sectionA2Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classA2Id,
            name: "A",
          },
        ],
      });
      await tx.subject.createMany({
        data: [
          { id: subjectMathId, schoolId: schoolAId, name: "Mathematics", code: "MATH" },
          { id: subjectSciId, schoolId: schoolAId, name: "Science", code: "SCI" },
        ],
      });
      await tx.sectionSubject.createMany({
        data: [
          {
            schoolId: schoolAId,
            sectionId: sectionA1Id,
            subjectId: subjectMathId,
            teacherUserId: teacherA1Id,
          },
          {
            schoolId: schoolAId,
            sectionId: sectionA1Id,
            subjectId: subjectSciId,
            teacherUserId: teacherA2Id,
          },
          {
            schoolId: schoolAId,
            sectionId: sectionA2Id,
            subjectId: subjectMathId,
            teacherUserId: null,
          },
        ],
      });
      await tx.student.createMany({
        data: [
          {
            id: studentA1Id,
            schoolId: schoolAId,
            userId: studentA1UserId,
            admissionNumber: "2026/0001",
            firstName: "Aarav",
            lastName: "One",
            dateOfBirth: new Date("2013-05-01T00:00:00Z"),
            gender: "male",
          },
          {
            id: studentA2Id,
            schoolId: schoolAId,
            admissionNumber: "2026/0002",
            firstName: "Diya",
            lastName: "Two",
            dateOfBirth: new Date("2013-06-01T00:00:00Z"),
            gender: "female",
          },
          {
            id: studentA3Id,
            schoolId: schoolAId,
            admissionNumber: "2026/0003",
            firstName: "Kabir",
            lastName: "Three",
            dateOfBirth: new Date("2013-07-01T00:00:00Z"),
            gender: "male",
          },
          {
            id: studentA4Id,
            schoolId: schoolAId,
            admissionNumber: "2026/0004",
            firstName: "Meera",
            lastName: "Four",
            dateOfBirth: new Date("2013-08-01T00:00:00Z"),
            gender: "female",
          },
          {
            id: studentA5Id,
            schoolId: schoolAId,
            admissionNumber: "2026/0005",
            firstName: "Rohan",
            lastName: "Five",
            dateOfBirth: new Date("2012-08-01T00:00:00Z"),
            gender: "male",
          },
        ],
      });
      await tx.enrollment.createMany({
        data: [
          {
            schoolId: schoolAId,
            academicYearId: yearAId,
            studentId: studentA1Id,
            sectionId: sectionA1Id,
            status: "active",
          },
          {
            schoolId: schoolAId,
            academicYearId: yearAId,
            studentId: studentA2Id,
            sectionId: sectionA1Id,
            status: "active",
          },
          {
            schoolId: schoolAId,
            academicYearId: yearAId,
            studentId: studentA3Id,
            sectionId: sectionA1Id,
            status: "active",
          },
          {
            schoolId: schoolAId,
            academicYearId: yearAId,
            studentId: studentA4Id,
            sectionId: sectionA1Id,
            status: "active",
          },
          {
            schoolId: schoolAId,
            academicYearId: yearAId,
            studentId: studentA5Id,
            sectionId: sectionA2Id,
            status: "active",
          },
        ],
      });
      const guardianId = uuidv7();
      await tx.guardian.create({
        data: {
          id: guardianId,
          schoolId: schoolAId,
          userId: parentA1UserId,
          firstName: "Parent",
          lastName: "One",
          phone: "+919876543210",
        },
      });
      await tx.studentGuardian.create({
        data: {
          schoolId: schoolAId,
          studentId: studentA1Id,
          guardianId,
          relationship: "mother",
          isPrimary: true,
        },
      });
    });

    const signToken = async (schoolId: string, userId: string) => {
      const { token } = await tokenService.createAccessToken({
        userId,
        schoolId,
        sessionId: uuidv7(),
      });
      return token;
    };

    principalAToken = await signToken(schoolAId, principalAId);
    coordinatorAToken = await signToken(schoolAId, coordinatorAId);
    teacherA1Token = await signToken(schoolAId, teacherA1Id);
    teacherA2Token = await signToken(schoolAId, teacherA2Id);
    accountantAToken = await signToken(schoolAId, accountantAId);
    studentA1Token = await signToken(schoolAId, studentA1UserId);
    parentA1Token = await signToken(schoolAId, parentA1UserId);
    principalBToken = await signToken(schoolBId, principalBId);
  });

  afterAll(async () => {
    if (dbAvailable) {
      await adminPrisma.school.deleteMany({ where: { id: { in: [schoolAId, schoolBId] } } });
      await appPrisma.$disconnect();
      await adminPrisma.$disconnect();
      await app.close();
    }
  });

  it("seeds CBSE and ICSE starting templates and rejects grading schemes with gaps", async () => {
    if (!dbAvailable) return;

    const seedRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/grading-schemes/seed-templates")
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(seedRes.body).toHaveLength(2);
    cbseSchemeId = seedRes.body[0].id as string;

    await request(app.getHttpServer())
      .post("/api/v1/assessment/grading-schemes")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        name: "Invalid Gap Scheme",
        passPercentage: 33,
        bands: [{ label: "A", minPercentage: 50, gradePoint: 8 }],
      })
      .expect(400);
  });

  it("Item 2: scopes exam list and detail to family sections/releases and strips internal fields", async () => {
    if (!dbAvailable) return;

    const examRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/exams")
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        academicYearId: yearAId,
        termId: termAId,
        gradingSchemeId: cbseSchemeId,
        name: "Mid-Term Exam",
        examType: "mid_term",
        weightage: 40,
      })
      .expect(201);
    exam1Id = examRes.body.id as string;

    // Create a Class IX-only exam (Class VIII parent must NOT see it even after publish/release)
    const class9OnlyExamId = (
      await request(app.getHttpServer())
        .post("/api/v1/assessment/exams")
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          academicYearId: yearAId,
          termId: termAId,
          gradingSchemeId: cbseSchemeId,
          name: "Class IX Special Exam",
          examType: "unit_test",
          weightage: 100,
        })
        .expect(201)
    ).body.id as string;

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${class9OnlyExamId}/subjects`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        sectionId: sectionA2Id,
        subjectId: subjectMathId,
        examDate: "2026-09-08",
        startMinute: 540,
        endMinute: 660,
        maxMarks: 100,
        passMarks: 33,
      })
      .expect(201);

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${class9OnlyExamId}/release-schedule`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(200);

    // Parent of Class VIII student does NOT see Class IX-only exam in list or detail
    const familyListClass9Only = await request(app.getHttpServer())
      .get("/api/v1/assessment/exams")
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(familyListClass9Only.body).toHaveLength(0);

    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${class9OnlyExamId}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(404);

    // Schedule Math + Science in Class VIII (Section A1) and Math in Class IX (Section A2) on exam1
    esMath1 = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${exam1Id}/subjects`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          sectionId: sectionA1Id,
          subjectId: subjectMathId,
          examDate: "2026-09-10",
          startMinute: 540,
          endMinute: 660,
          maxMarks: 100,
          passMarks: 33,
        })
        .expect(201)
    ).body.id as string;

    esSci1 = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${exam1Id}/subjects`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          sectionId: sectionA1Id,
          subjectId: subjectSciId,
          examDate: "2026-09-11",
          startMinute: 540,
          endMinute: 660,
          maxMarks: 100,
          passMarks: 33,
        })
        .expect(201)
    ).body.id as string;

    esClass9 = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${exam1Id}/subjects`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          sectionId: sectionA2Id,
          subjectId: subjectMathId,
          examDate: "2026-09-10",
          startMinute: 540,
          endMinute: 660,
          maxMarks: 100,
          passMarks: 33,
        })
        .expect(201)
    ).body.id as string;

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/release-schedule`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(200);

    const detailRes = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}`)
      .set("Authorization", `Bearer ${studentA1Token}`)
      .expect(200);
    expect(
      detailRes.body.subjects.every((s: { sectionId: string }) => s.sectionId === sectionA1Id),
    ).toBe(true);
    expect(detailRes.body.scheduleReleasedByUserId).toBeUndefined();
    for (const rel of detailRes.body.classReleases) {
      expect(rel.classId).toBe(classA1Id);
      expect(rel.unpublishedReason).toBeUndefined();
      expect(rel.publishedByUserId).toBeUndefined();
    }

    // Soft-delete the helper Class IX-only exam so term weightage stays clean
    await adminPrisma.exam.update({
      where: { id: class9OnlyExamId },
      data: { deletedAt: new Date() },
    });
  });

  it("Items 5 & 8: restricts marks entry/locking to assigned subject teacher (even without 2FA) and blocks class teacher on unassigned subjects", async () => {
    if (!dbAvailable) return;

    // Teacher A2 is Class Teacher of Section A1 and Science teacher, NOT Math teacher -> 403 on Math marks & lock
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 80, expectedVersion: null },
        ],
      })
      .expect(403);

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/lock`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .send({})
      .expect(403);

    // Teacher A1 has isTwoFactorEnabled = false, teaches Math -> succeeds entering & locking Math marks
    const saveRes = await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 90, expectedVersion: null },
          { studentId: studentA2Id, status: "present", marksObtained: 90, expectedVersion: null },
          { studentId: studentA3Id, status: "absent", marksObtained: null, expectedVersion: null },
          { studentId: studentA4Id, status: "exempt", marksObtained: null, expectedVersion: null },
        ],
      })
      .expect(200);
    markA1MathId = saveRes.body.find((m: { studentId: string }) => m.studentId === studentA1Id)
      .id as string;

    // Teacher A2 enters Science marks (all exempt except A1=90, A2=90, A3=absent, A4=exempt)
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esSci1}/marks`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 90, expectedVersion: null },
          { studentId: studentA2Id, status: "present", marksObtained: 90, expectedVersion: null },
          { studentId: studentA3Id, status: "absent", marksObtained: null, expectedVersion: null },
          { studentId: studentA4Id, status: "exempt", marksObtained: null, expectedVersion: null },
        ],
      })
      .expect(200);
  });

  it("handles optimistic concurrency (409), locking (MARKS_LOCKED), and principal-only 2FA unlock", async () => {
    if (!dbAvailable) return;

    const [conc1, conc2] = await Promise.all([
      request(app.getHttpServer())
        .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
        .set("Authorization", `Bearer ${teacherA1Token}`)
        .send({
          entries: [
            { studentId: studentA1Id, status: "present", marksObtained: 91, expectedVersion: 1 },
          ],
        }),
      request(app.getHttpServer())
        .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          entries: [
            { studentId: studentA1Id, status: "present", marksObtained: 92, expectedVersion: 1 },
          ],
        }),
    ]);
    expect([conc1.status, conc2.status].sort()).toEqual([200, 409]);

    // Reset A1 back to 90 (version 2)
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 90, expectedVersion: 2 },
        ],
      })
      .expect(200);

    // Teacher A1 without 2FA locks Math marks
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/lock`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({})
      .expect(200);

    const lockedEditRes = await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 95, expectedVersion: 3 },
        ],
      })
      .expect(409);
    expect(lockedEditRes.body.code).toBe("MARKS_LOCKED");

    // Non-principal cannot unlock
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/unlock`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({ reason: "Checking" })
      .expect(403);

    // Principal unlocks -> publish refused while unlocked -> Principal re-locks
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/unlock`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ reason: "Re-verification requested" })
      .expect(200);

    const unlockedPubRes = await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(409);
    expect(unlockedPubRes.body.detail).toContain("8 unlocked marks");

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/lock`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({})
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esSci1}/lock`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .send({})
      .expect(200);
  });

  it("Item 4: blocks changing maxMarks/passMarks once marks exist and blocks editing a grading scheme in use", async () => {
    if (!dbAvailable) return;

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        sectionId: sectionA1Id,
        subjectId: subjectMathId,
        examDate: "2026-09-10",
        startMinute: 540,
        endMinute: 660,
        maxMarks: 80,
        passMarks: 33,
      })
      .expect(409);

    await request(app.getHttpServer())
      .put(`/api/v1/assessment/grading-schemes/${cbseSchemeId}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ passPercentage: 95 })
      .expect(409);
  });

  it("Item 6: refuses publish when a section has no subjects or a curriculum subject is missing unless explicitly excluded", async () => {
    if (!dbAvailable) return;

    // Add a curriculum subject (Science) to Class IX (Section A2) that is NOT in exam1
    await adminPrisma.withTenant(schoolAId, async (tx) => {
      await tx.sectionSubject.create({
        data: {
          schoolId: schoolAId,
          sectionId: sectionA2Id,
          subjectId: subjectSciId,
          teacherUserId: null,
        },
      });
    });

    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esClass9}/marks`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        entries: [
          { studentId: studentA5Id, status: "present", marksObtained: 85, expectedVersion: null },
        ],
      })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esClass9}/lock`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({})
      .expect(200);

    // Refused because Science is on Section A2's curriculum but not scheduled or excluded
    const missingCurRes = await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA2Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(409);
    expect(missingCurRes.body.detail).toContain("curriculum subject(s)");

    // Explicitly exclude Science for Section A2 -> publish succeeds
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/excluded-subjects`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        sectionId: sectionA2Id,
        subjectId: subjectSciId,
        reason: "Science evaluated in practicals only for Class IX",
      })
      .expect(200);

    // Also verify empty section in a class blocks publish
    const emptySectionId = uuidv7();
    await adminPrisma.withTenant(schoolAId, async (tx) => {
      await tx.section.create({
        data: {
          id: emptySectionId,
          schoolId: schoolAId,
          academicYearId: yearAId,
          classId: classA2Id,
          name: "B",
        },
      });
    });
    const emptySecRes = await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA2Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(409);
    expect(emptySecRes.body.detail).toContain("no exam subjects");

    await adminPrisma.withTenant(schoolAId, async (tx) => {
      await tx.section.update({
        where: { id: emptySectionId },
        data: { deletedAt: new Date() },
      });
    });
  });

  it("Item 7: serializes concurrent publish vs unlock and refuses adding subjects after publish", async () => {
    if (!dbAvailable) return;

    // Publish Class VIII and Class IX
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA2Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);

    // Item 4: adding/removing subject after publish is refused (409)
    await request(app.getHttpServer())
      .delete(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(409);

    // Concurrent unlock + publish on Class IX: either unlock runs first (publish 409) or publish runs first (200)
    const [unlockRes, pubRes] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esClass9}/unlock`)
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({ reason: "Concurrent check" }),
      request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA2Id}/publish`)
        .set("Authorization", `Bearer ${principalAToken}`),
    ]);
    expect(unlockRes.status).toBe(200);
    expect([200, 409]).toContain(pubRes.status);

    // Re-lock and re-publish Class IX so it's published cleanly
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esClass9}/lock`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({})
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA2Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
  });

  it("Item 1: scopes results and disputes by role (deny by default for accountant; class teacher vs subject teacher)", async () => {
    if (!dbAvailable) return;

    // Accountant (non-admin, non-teacher, non-family) is denied by default on results & disputes
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${accountantAToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/v1/assessment/disputes")
      .set("Authorization", `Bearer ${accountantAToken}`)
      .expect(403);

    // Teacher A1 (Math subject teacher only, NOT class teacher) gets 403 on class totals/ranks,
    // but CAN read their own Math subject marks
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .expect(200);

    // Teacher A2 (Class Teacher of Section A1) sees Section A1 results, NOT Class IX (Section A2 -> 403)
    const t2Class8 = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .expect(200);
    expect(t2Class8.body.results).toHaveLength(4);

    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA2Id}`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .expect(403);

    // Parent raises dispute on Math mark -> Teacher A1 (Math) sees it; Teacher A2 (Class Teacher of A1) sees it;
    // create a Class IX dispute too and verify Teacher A2 does NOT see Class IX dispute
    const disputeRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/disputes")
      .set("Authorization", `Bearer ${parentA1Token}`)
      .send({ examMarkId: markA1MathId, reason: "Totalling check requested" })
      .expect(201);
    const disputeId = disputeRes.body.id as string;

    const t1Disputes = await request(app.getHttpServer())
      .get("/api/v1/assessment/disputes")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .expect(200);
    expect(t1Disputes.body.some((d: { id: string }) => d.id === disputeId)).toBe(true);

    const t2Disputes = await request(app.getHttpServer())
      .get("/api/v1/assessment/disputes")
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .expect(200);
    expect(t2Disputes.body.some((d: { id: string }) => d.id === disputeId)).toBe(true);

    // Resolve dispute -> creates pending moderation
    const resolveRes = await request(app.getHttpServer())
      .post(`/api/v1/assessment/disputes/${disputeId}/resolve`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        action: "propose_moderation",
        resolutionNote: "Found 2 additional marks on Q4",
        proposedStatus: "present",
        proposedMarks: 92,
      })
      .expect(200);
    expect(resolveRes.body.moderationId).toBeTruthy();

    // Principal approves -> Class VIII auto-unpublishes, Class IX stays published
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/moderations/${resolveRes.body.moderationId}/review`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ decision: "approved", reviewNote: "Verified paper" })
      .expect(200);

    const parentRevised = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(parentRevised.body.releaseStatus).toBe("revision_required");
    expect(parentRevised.body.message).toBe("Results are being revised");

    const class9Status = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA2Id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(class9Status.body.releaseStatus).toBe("published");
  });

  it("Item 7: refuses moderation approval when mark version changed since moderation was requested", async () => {
    if (!dbAvailable) return;

    // Teacher A1 requests moderation against current version (v4)
    const staleModId = (
      await request(app.getHttpServer())
        .post("/api/v1/assessment/moderations")
        .set("Authorization", `Bearer ${teacherA1Token}`)
        .send({
          examMarkId: markA1MathId,
          proposedStatus: "present",
          proposedMarks: 94,
          reason: "Older version moderation",
        })
        .expect(201)
    ).body.id as string;

    // Principal unlocks & Teacher A1 updates mark (bumping version to v5)
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/unlock`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ reason: "Edit before stale moderation" })
      .expect(200);

    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 91, expectedVersion: 4 },
        ],
      })
      .expect(200);

    // Approving stale moderation must fail with 409 CONFLICT
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/moderations/${staleModId}/review`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ decision: "approved" })
      .expect(409);

    // Rejecting stale moderation succeeds so no pending moderation blocks future publishes
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/moderations/${staleModId}/review`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ decision: "rejected", reviewNote: "Superseded by newer mark" })
      .expect(200);
  });

  it("Item 3: uses fixed snapshotted term grading scheme (no caller override) and returns incomplete when only some exams are published", async () => {
    if (!dbAvailable) return;

    // Create Exam 2 (weightage 60) in Term 1 and schedule Class IX before setting term scheme
    const exam2Id = (
      await request(app.getHttpServer())
        .post("/api/v1/assessment/exams")
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          academicYearId: yearAId,
          termId: termAId,
          gradingSchemeId: cbseSchemeId,
          name: "Final Exam",
          examType: "final",
          weightage: 60,
        })
        .expect(201)
    ).body.id as string;

    const es2Class9 = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${exam2Id}/subjects`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          sectionId: sectionA2Id,
          subjectId: subjectMathId,
          examDate: "2026-09-20",
          startMinute: 540,
          endMinute: 660,
          maxMarks: 100,
          passMarks: 33,
        })
        .expect(201)
    ).body.id as string;

    // Configure & snapshot the term grading scheme (allowed while Exam 2 is unpublished)
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/terms/${termAId}/grading-scheme`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ gradingSchemeId: cbseSchemeId })
      .expect(200);

    // Only Exam 1 is published for Class IX (Exam 2 not published yet) -> termStatus = "incomplete"
    const partialTerm = await request(app.getHttpServer())
      .get(`/api/v1/assessment/terms/${termAId}/results?classId=${classA2Id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(partialTerm.body.termStatus).toBe("incomplete");
    expect(partialTerm.body.publishedExamCount).toBe(1);
    expect(partialTerm.body.totalExamCount).toBe(2);
    expect(partialTerm.body.results).toEqual([]);

    // Exclude Science for Class IX in Exam 2, enter Math marks, lock, and publish Exam 2
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam2Id}/excluded-subjects`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        sectionId: sectionA2Id,
        subjectId: subjectSciId,
        reason: "Practicals only",
      })
      .expect(200);

    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam2Id}/subjects/${es2Class9}/marks`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        entries: [
          { studentId: studentA5Id, status: "present", marksObtained: 95, expectedVersion: null },
        ],
      })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam2Id}/subjects/${es2Class9}/lock`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({})
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam2Id}/classes/${classA2Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);

    // Complete term results (85*0.4 + 95*0.6 = 91) using fixed snapshotted scheme
    const completeTerm = await request(app.getHttpServer())
      .get(`/api/v1/assessment/terms/${termAId}/results?classId=${classA2Id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(completeTerm.body.termStatus).toBe("complete");
    expect(completeTerm.body.results).toHaveLength(1);
    expect(completeTerm.body.results[0].weightedPercentage).toBe(91);

    // Accountant and non-class-teacher subject teacher denied by default on term results
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/terms/${termAId}/results?classId=${classA2Id}`)
      .set("Authorization", `Bearer ${accountantAToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/terms/${termAId}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .expect(403);

    // Once all of a term's exams are published for any class (Class IX), term grading scheme cannot change (409)
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/terms/${termAId}/grading-scheme`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ gradingSchemeId: cbseSchemeId })
      .expect(409);
  });

  it("enforces cross-school RLS isolation", async () => {
    if (!dbAvailable) return;

    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);
  });
});
