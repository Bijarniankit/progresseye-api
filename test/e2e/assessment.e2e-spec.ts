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
  const teacherA1Id = uuidv7();
  const teacherA2Id = uuidv7();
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
  let studentA1Token: string;
  let parentA1Token: string;
  let principalBToken: string;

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
      { id: teacherA1Id, email: "t1-a@test.edu", slug: "teacher" },
      { id: teacherA2Id, email: "t2-a@test.edu", slug: "teacher" },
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
      // Teacher A1 teaches Math in Section A1; Teacher A2 teaches Science in Section A1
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

  it("runs full Phase 17a assessment flow as progresseye_app: templates, scoping, concurrency, lock/unlock, publish preconditions, ranks, snapshots, moderations, disputes & auto-unpublish", async () => {
    if (!dbAvailable) return;

    // 1. Seed CBSE & ICSE starting templates
    const seedRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/grading-schemes/seed-templates")
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(seedRes.body).toHaveLength(2);
    const cbseSchemeId = seedRes.body[0].id as string;

    // Reject scheme without 0% lower bound
    await request(app.getHttpServer())
      .post("/api/v1/assessment/grading-schemes")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        name: "Invalid Gap Scheme",
        passPercentage: 33,
        bands: [{ label: "A", minPercentage: 50, gradePoint: 8 }],
      })
      .expect(400);

    // 2. Create two exams in Term 1 (weightages 40 + 60 = 100)
    const exam1Res = await request(app.getHttpServer())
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
    const exam1Id = exam1Res.body.id as string;

    const exam2Res = await request(app.getHttpServer())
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
      .expect(201);
    const exam2Id = exam2Res.body.id as string;

    // Unreleased exam is invisible to parent/student
    const familyListBefore = await request(app.getHttpServer())
      .get("/api/v1/assessment/exams")
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(familyListBefore.body).toHaveLength(0);

    // 3. Schedule Math & Science for Section A1 (Class VIII) and Math for Section A2 (Class IX)
    const esMath1 = (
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

    const esClass9 = (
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

    // Release schedule: parent sees schedule, but results stay 409 RESULTS_NOT_PUBLISHED
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/release-schedule`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(200);

    const familyListAfterSchedule = await request(app.getHttpServer())
      .get("/api/v1/assessment/exams")
      .set("Authorization", `Bearer ${studentA1Token}`)
      .expect(200);
    expect(familyListAfterSchedule.body).toHaveLength(1);

    const earlyResultsRes = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(409);
    expect(earlyResultsRes.body.code).toBe("RESULTS_NOT_PUBLISHED");

    // 4. Teacher scoping: Teacher A2 (Science) cannot enter Math marks
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/marks`)
      .set("Authorization", `Bearer ${teacherA2Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 80, expectedVersion: null },
        ],
      })
      .expect(403);

    // Teacher A1 enters Math marks for Section A1: A1=90, A2=90, A3=AB, A4=EXEMPT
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
    const markA1Id = saveRes.body.find((m: { studentId: string }) => m.studentId === studentA1Id)
      .id as string;

    // Concurrent update on A1 with expectedVersion: 1 -> one 200, one 409 CONFLICT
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

    // 5. Lock marks -> edits get 409 MARKS_LOCKED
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

    // Principal unlocks & re-locks
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/unlock`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ reason: "Re-verification requested" })
      .expect(200);

    // Publish refused while unlocked
    const unlockedPubRes = await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(409);
    expect(unlockedPubRes.body.detail).toContain("4 unlocked marks");

    // Re-lock A1
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/subjects/${esMath1}/lock`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({})
      .expect(200);

    // Also enter & lock Class IX so we can verify Class IX stays published when Class VIII auto-unpublishes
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

    // 6. Publish both Class VIII and Class IX
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${exam1Id}/classes/${classA2Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);

    // Check ranks (1, 1, 3, null)
    const staffResults = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    const byStu = new Map<string, any>(staffResults.body.results.map((r: any) => [r.studentId, r]));
    expect(byStu.get(studentA1Id).classRank).toBe(1);
    expect(byStu.get(studentA2Id).classRank).toBe(1);
    expect(byStu.get(studentA3Id).classRank).toBe(3);
    expect(byStu.get(studentA3Id).passed).toBe(false);
    expect(byStu.get(studentA4Id).classRank).toBeNull();

    // Parent sees only linked child A1
    const parentResults = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(parentResults.body.releaseStatus).toBe("published");
    expect(parentResults.body.results).toHaveLength(1);
    expect(parentResults.body.results[0].studentId).toBe(studentA1Id);

    // Editing grading scheme later does NOT change published snapshot
    await request(app.getHttpServer())
      .put(`/api/v1/assessment/grading-schemes/${cbseSchemeId}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ passPercentage: 95 })
      .expect(200);
    const parentResultsAfterSchemeEdit = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(parentResultsAfterSchemeEdit.body.results[0].passed).toBe(true);
    expect(parentResultsAfterSchemeEdit.body.results[0].grade).toBe("A1");

    // 7. Parent raises dispute -> Teacher resolves via moderation -> Principal approves -> Class VIII auto-unpublishes (Class IX unaffected!)
    const disputeRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/disputes")
      .set("Authorization", `Bearer ${parentA1Token}`)
      .send({ examMarkId: markA1Id, reason: "Totalling check requested" })
      .expect(201);
    const disputeId = disputeRes.body.id as string;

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
    const modId = resolveRes.body.moderationId as string;
    expect(modId).toBeTruthy();

    // Principal cannot self-approve own moderation (create & try)
    const selfMod = (
      await request(app.getHttpServer())
        .post("/api/v1/assessment/moderations")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          examMarkId: markA1Id,
          proposedStatus: "present",
          proposedMarks: 93,
          reason: "Self test",
        })
        .expect(201)
    ).body.id as string;
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/moderations/${selfMod}/review`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ decision: "approved" })
      .expect(403);
    // Clean up selfMod by having principal reject? Wait, self-review is blocked; cancel/leave or publish checks pending. Let's have a 2nd principal? No, better: teacher requested `modId`! Wait: `selfMod` is `pending` so let's not block re-publish, or only create `selfMod` after testing, or reject `selfMod`? Even cleaner: test `selfMod` after or use `selfMod` on a separate mark, or delete/check!

    // Principal approves teacher's moderation `modId` -> Class VIII auto-unpublishes!
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/moderations/${modId}/review`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ decision: "approved", reviewNote: "Verified paper" })
      .expect(200);

    const parentRevised = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(parentRevised.body.releaseStatus).toBe("revision_required");
    expect(parentRevised.body.message).toBe("Results are being revised");
    expect(parentRevised.body.results).toEqual([]);

    // Class IX remains published!
    const class9Status = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}/results?classId=${classA2Id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(class9Status.body.releaseStatus).toBe("published");

    // 8. Cross-school RLS isolation: School B principal gets 404 on School A exam
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${exam1Id}`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);

    // 9. Term weighted results (publish exam2 on Class IX with weight 60 + exam1 on Class IX with weight 40)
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

    const termWeighted = await request(app.getHttpServer())
      .get(
        `/api/v1/assessment/terms/${termAId}/results?classId=${classA2Id}&gradingSchemeId=${cbseSchemeId}`,
      )
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    // 85 * 0.4 + 95 * 0.6 = 34 + 57 = 91
    expect(termWeighted.body.results).toHaveLength(1);
    expect(termWeighted.body.results[0].weightedPercentage).toBe(91);
  });
});
