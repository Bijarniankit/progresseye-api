import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { AuthEmailNotificationService } from "../../src/modules/identity/infra/auth-email-notification.service";

jest.setTimeout(60000);

describe("Phase 16a: Timetable, Leave & Substitutions E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let redisService: RedisService;
  let dbAvailable = false;

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const principalA2Id = uuidv7();
  const teacherA1Id = uuidv7();
  const studentAId = uuidv7();
  const parentAId = uuidv7();
  const customReaderAId = uuidv7();
  const principalBId = uuidv7();

  const principalAStaffId = uuidv7();
  const teacherA1StaffId = uuidv7();
  const importedSubStaffId = uuidv7();
  const freeSubStaffId = uuidv7();
  const unlinkedColleagueStaffId = uuidv7();

  const yearAId = uuidv7();
  const classAId = uuidv7();
  const sectionA1Id = uuidv7();
  const sectionA2Id = uuidv7();
  const subjectA1Id = uuidv7();
  const subjectA2Id = uuidv7();

  let principalAToken: string;
  let principalA2Token: string;
  let teacherA1Token: string;
  let studentAToken: string;
  let parentAToken: string;
  let customReaderAToken: string;
  let principalBToken: string;
  let teacherRoleAId: string;

  const capturedInviteTokens: Array<{ email: string; token: string }> = [];

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(AuthEmailNotificationService)
      .useValue({
        sendInviteEmail: jest.fn(async (email: string, token: string) => {
          capturedInviteTokens.push({ email, token });
        }),
        sendVerificationEmail: jest.fn(async () => {}),
        sendPasswordResetEmail: jest.fn(async () => {}),
      })
      .compile();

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
    const passwordHash = await argon2.hash("Password12345!", { type: argon2.argon2id });

    await prisma.school.createMany({
      data: [
        { id: schoolAId, name: "Timetable School A", slug: `tt-a-${schoolAId.slice(0, 8)}` },
        { id: schoolBId, name: "Timetable School B", slug: `tt-b-${schoolBId.slice(0, 8)}` },
      ],
    });

    await roleService.seedBuiltInRolesForSchool(schoolAId);
    await roleService.seedBuiltInRolesForSchool(schoolBId);

    await prisma.withTenant(schoolAId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId: schoolAId } });
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));
      teacherRoleAId = roleBySlug.get("teacher")!;

      const customReadRoleId = uuidv7();
      const slotReadPerm = await tx.permission.findUniqueOrThrow({
        where: { code: "timetable.slot.read" },
      });
      await tx.role.create({
        data: {
          id: customReadRoleId,
          schoolId: schoolAId,
          name: "Timetable Observer",
          slug: `tt_observer_${schoolAId.slice(0, 6)}`,
          isSystem: false,
        },
      });
      await tx.rolePermission.create({
        data: { schoolId: schoolAId, roleId: customReadRoleId, permissionId: slotReadPerm.id },
      });

      await tx.user.createMany({
        data: [
          {
            id: principalAId,
            schoolId: schoolAId,
            email: `principal-tt-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Principal",
            lastName: "Alpha",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: true,
            emailVerifiedAt: new Date(),
          },
          {
            id: principalA2Id,
            schoolId: schoolAId,
            email: `principal2-tt-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Vice",
            lastName: "Principal",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: true,
            emailVerifiedAt: new Date(),
          },
          {
            id: teacherA1Id,
            schoolId: schoolAId,
            email: `teacher1-tt-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Asha",
            lastName: "Verma",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: studentAId,
            schoolId: schoolAId,
            email: `student-tt-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Kabir",
            lastName: "Sharma",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: parentAId,
            schoolId: schoolAId,
            email: `parent-tt-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Neha",
            lastName: "Sharma",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: customReaderAId,
            schoolId: schoolAId,
            email: `observer-tt-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Custom",
            lastName: "Observer",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
        ],
      });

      await tx.userRole.createMany({
        data: [
          { schoolId: schoolAId, userId: principalAId, roleId: roleBySlug.get("principal")! },
          { schoolId: schoolAId, userId: principalA2Id, roleId: roleBySlug.get("principal")! },
          { schoolId: schoolAId, userId: teacherA1Id, roleId: teacherRoleAId },
          { schoolId: schoolAId, userId: studentAId, roleId: roleBySlug.get("student")! },
          { schoolId: schoolAId, userId: parentAId, roleId: roleBySlug.get("parent")! },
          { schoolId: schoolAId, userId: customReaderAId, roleId: customReadRoleId },
        ],
      });

      await tx.staffProfile.createMany({
        data: [
          {
            id: principalAStaffId,
            schoolId: schoolAId,
            userId: principalAId,
            firstName: "Principal",
            lastName: "Alpha",
            designation: "Principal",
            isActive: true,
          },
          {
            id: teacherA1StaffId,
            schoolId: schoolAId,
            userId: teacherA1Id,
            firstName: "Asha",
            lastName: "Verma",
            designation: "Senior Teacher",
            isActive: true,
          },
          {
            id: importedSubStaffId,
            schoolId: schoolAId,
            userId: null, // Imported staff without login
            firstName: "Rohan",
            lastName: "Kulkarni",
            designation: "Visiting Lecturer",
            isActive: true,
          },
          {
            id: freeSubStaffId,
            schoolId: schoolAId,
            userId: null,
            firstName: "Meera",
            lastName: "Nair",
            designation: "Substitute Teacher",
            isActive: true,
          },
          {
            id: unlinkedColleagueStaffId,
            schoolId: schoolAId,
            userId: null,
            firstName: "Vikram",
            lastName: "Joshi",
            designation: "Lab Assistant",
            isActive: true,
          },
        ],
      });

      await tx.academicYear.create({
        data: {
          id: yearAId,
          schoolId: schoolAId,
          name: "AY 2026-27",
          startDate: new Date("2026-04-01T00:00:00.000Z"),
          endDate: new Date("2027-03-31T00:00:00.000Z"),
          isCurrent: true,
        },
      });
      await tx.schoolClass.create({
        data: { id: classAId, schoolId: schoolAId, name: "Class 8", sortOrder: 8 },
      });
      await tx.section.createMany({
        data: [
          {
            id: sectionA1Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classAId,
            name: "A",
          },
          {
            id: sectionA2Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classAId,
            name: "B",
          },
        ],
      });
      await tx.subject.createMany({
        data: [
          { id: subjectA1Id, schoolId: schoolAId, name: "Mathematics", code: "MATH-8" },
          { id: subjectA2Id, schoolId: schoolAId, name: "Physics", code: "PHY-8" },
        ],
      });

      const studentRecId = uuidv7();
      const guardianRecId = uuidv7();
      await tx.student.create({
        data: {
          id: studentRecId,
          schoolId: schoolAId,
          userId: studentAId,
          admissionNumber: "2026/0001",
          firstName: "Kabir",
          lastName: "Sharma",
          dateOfBirth: new Date("2013-05-10T00:00:00.000Z"),
          gender: "male",
          status: "active",
        },
      });
      await tx.enrollment.create({
        data: {
          schoolId: schoolAId,
          studentId: studentRecId,
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          status: "active",
        },
      });
      await tx.guardian.create({
        data: {
          id: guardianRecId,
          schoolId: schoolAId,
          userId: parentAId,
          firstName: "Neha",
          lastName: "Sharma",
          phone: "+919876543210",
        },
      });
      await tx.studentGuardian.create({
        data: {
          schoolId: schoolAId,
          studentId: studentRecId,
          guardianId: guardianRecId,
          relationship: "mother",
          hasPortalAccess: true,
        },
      });
    });

    await prisma.withTenant(schoolBId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId: schoolBId } });
      const principalRoleB = roles.find((r) => r.slug === "principal")!;
      await tx.user.create({
        data: {
          id: principalBId,
          schoolId: schoolBId,
          email: `principal-tt-b-${schoolBId.slice(0, 6)}@example.com`,
          firstName: "Principal",
          lastName: "Beta",
          passwordHash,
          isActive: true,
          isTwoFactorEnabled: true,
          emailVerifiedAt: new Date(),
        },
      });
      await tx.userRole.create({
        data: { schoolId: schoolBId, userId: principalBId, roleId: principalRoleB.id },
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
    principalA2Token = await sign(principalA2Id, schoolAId);
    teacherA1Token = await sign(teacherA1Id, schoolAId);
    studentAToken = await sign(studentAId, schoolAId);
    parentAToken = await sign(parentAId, schoolAId);
    customReaderAToken = await sign(customReaderAId, schoolAId);
    principalBToken = await sign(principalBId, schoolBId);
  });

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.school.deleteMany({
        where: { id: { in: [schoolAId, schoolBId] } },
      });
    }
    await redisService?.onModuleDestroy();
    await app?.close();
  });

  it("enforces period overlap exclusion, room conflicts, and STRUCTURE_IN_USE delete guard", async () => {
    if (!dbAvailable) return;

    const p1Res = await request(app.getHttpServer())
      .post("/api/v1/timetable/periods")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        name: "Period 1",
        sortOrder: 1,
        startMinute: 480,
        endMinute: 525,
      })
      .expect(201);

    const p2Res = await request(app.getHttpServer())
      .post("/api/v1/timetable/periods")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        name: "Period 2",
        sortOrder: 2,
        startMinute: 525,
        endMinute: 570,
      })
      .expect(201);

    // Overlapping [500, 540) must hit btree_gist -> 409 CONFLICT
    const overlapPeriod = await request(app.getHttpServer())
      .post("/api/v1/timetable/periods")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        name: "Overlap Period",
        sortOrder: 3,
        startMinute: 500,
        endMinute: 540,
      })
      .expect(409);
    expect(overlapPeriod.body.code).toBe("CONFLICT");

    const roomRes = await request(app.getHttpServer())
      .post("/api/v1/timetable/rooms")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Room 101", building: "Main", capacity: 40 })
      .expect(201);

    // Schedule slot for imported staff (userId = null) -> succeeds and omits email
    const slotRes = await request(app.getHttpServer())
      .post("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        subjectId: subjectA1Id,
        teacherStaffId: importedSubStaffId,
        roomId: roomRes.body.id,
        periodId: p1Res.body.id,
        dayOfWeek: 1,
        effectiveFrom: "2026-04-01",
        effectiveTo: "2026-09-30",
      })
      .expect(201);

    expect(slotRes.body.teacher.isLinkedToUser).toBe(false);
    expect(slotRes.body.teacher.email).toBeUndefined();

    // Slot effective dates outside academic year (2026-04-01..2027-03-31) must be rejected on create and update
    await request(app.getHttpServer())
      .post("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        subjectId: subjectA1Id,
        teacherStaffId: importedSubStaffId,
        periodId: p1Res.body.id,
        dayOfWeek: 4,
        effectiveFrom: "2026-03-15",
        effectiveTo: "2026-09-30",
      })
      .expect(400);

    await request(app.getHttpServer())
      .put(`/api/v1/timetable/slots/${slotRes.body.id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ effectiveTo: "2027-04-15" })
      .expect(400);

    // Deleting period or room in use returns 409 STRUCTURE_IN_USE
    const delPeriod = await request(app.getHttpServer())
      .delete(`/api/v1/timetable/periods/${p1Res.body.id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(409);
    expect(delPeriod.body.code).toBe("STRUCTURE_IN_USE");

    const delRoom = await request(app.getHttpServer())
      .delete(`/api/v1/timetable/rooms/${roomRes.body.id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(409);
    expect(delRoom.body.code).toBe("STRUCTURE_IN_USE");

    // Overlapping date range for same teacher/day/period fails with 409 CONFLICT
    const teacherOverlap = await request(app.getHttpServer())
      .post("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        subjectId: subjectA2Id,
        teacherStaffId: importedSubStaffId,
        periodId: p1Res.body.id,
        dayOfWeek: 1,
        effectiveFrom: "2026-06-01",
        effectiveTo: "2026-10-31",
      })
      .expect(409);
    expect(teacherOverlap.body.code).toBe("CONFLICT");

    // Non-overlapping mid-year replacement succeeds (2026-10-01 .. 2027-03-31)
    await request(app.getHttpServer())
      .post("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        subjectId: subjectA2Id,
        teacherStaffId: importedSubStaffId,
        roomId: roomRes.body.id,
        periodId: p1Res.body.id,
        dayOfWeek: 1,
        effectiveFrom: "2026-10-01",
        effectiveTo: "2027-03-31",
      })
      .expect(201);

    // Concurrent slot creation on p2Res for the same teacher -> one 201, one 409
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/timetable/slots")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          subjectId: subjectA1Id,
          teacherStaffId: principalAStaffId,
          periodId: p2Res.body.id,
          dayOfWeek: 2,
          effectiveFrom: "2026-04-01",
          effectiveTo: "2027-03-31",
        }),
      request(app.getHttpServer())
        .post("/api/v1/timetable/slots")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          academicYearId: yearAId,
          sectionId: sectionA2Id,
          subjectId: subjectA2Id,
          teacherStaffId: principalAStaffId,
          periodId: p2Res.body.id,
          dayOfWeek: 2,
          effectiveFrom: "2026-04-01",
          effectiveTo: "2027-03-31",
        }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
  });

  it("links an existing staff_profiles row when an invited staff member joins", async () => {
    if (!dbAvailable) return;

    const inviteEmail = `rohan.kulkarni.${schoolAId.slice(0, 6)}@example.com`;
    await request(app.getHttpServer())
      .post("/api/v1/identity/invites")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        roleId: teacherRoleAId,
        email: inviteEmail,
        firstName: "Rohan",
        lastName: "Kulkarni",
        staffProfileId: importedSubStaffId,
      })
      .expect(201);

    const captured = capturedInviteTokens.find((t) => t.email === inviteEmail);
    expect(captured).toBeDefined();

    await request(app.getHttpServer())
      .post("/api/v1/auth/invites/join")
      .send({
        token: captured!.token,
        password: "StrongInvitePass!2026",
      })
      .expect(200);

    const linkedProfile = await prisma.withTenant(schoolAId, (tx) =>
      tx.staffProfile.findUniqueOrThrow({ where: { id: importedSubStaffId } }),
    );
    expect(linkedProfile.userId).not.toBeNull();

    const slotsRes = await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?teacherStaffId=${importedSubStaffId}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(slotsRes.body.length).toBeGreaterThan(0);
    expect(slotsRes.body[0].teacher.isLinkedToUser).toBe(true);

    // Invite WITHOUT staffProfileId, joined with a colleague's name ("Vikram Joshi"), must link NOTHING
    const unlinkedEmail = `spoof.colleague.${schoolAId.slice(0, 6)}@example.com`;
    await request(app.getHttpServer())
      .post("/api/v1/identity/invites")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        roleId: teacherRoleAId,
        email: unlinkedEmail,
      })
      .expect(201);

    const unlinkedCaptured = capturedInviteTokens.find((t) => t.email === unlinkedEmail);
    expect(unlinkedCaptured).toBeDefined();

    await request(app.getHttpServer())
      .post("/api/v1/auth/invites/join")
      .send({
        token: unlinkedCaptured!.token,
        password: "StrongInvitePass!2026",
        firstName: "Vikram",
        lastName: "Joshi",
      })
      .expect(200);

    const colleagueProfile = await prisma.withTenant(schoolAId, (tx) =>
      tx.staffProfile.findUniqueOrThrow({ where: { id: unlinkedColleagueStaffId } }),
    );
    expect(colleagueProfile.userId).toBeNull();
  });

  it("enforces leave RBAC, self-approval block, overlap, substitution concurrency, slot-edit guard, and leave revoke cascade", async () => {
    if (!dbAvailable) return;

    // Create Period 3 for clean substitution concurrency tests
    const p3 = await request(app.getHttpServer())
      .post("/api/v1/timetable/periods")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        name: "Period 3",
        sortOrder: 3,
        startMinute: 580,
        endMinute: 625,
      })
      .expect(201);

    // Slot on Wednesday (dayOfWeek = 3) for teacherA1StaffId (2026-07-01 is Wednesday)
    const wedSlot = await request(app.getHttpServer())
      .post("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        subjectId: subjectA1Id,
        teacherStaffId: teacherA1StaffId,
        periodId: p3.body.id,
        dayOfWeek: 3,
        effectiveFrom: "2026-04-01",
        effectiveTo: "2027-03-31",
      })
      .expect(201);

    // Another slot on Wednesday Period 3 in sectionA2Id for importedSubStaffId
    await request(app.getHttpServer())
      .post("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        subjectId: subjectA2Id,
        teacherStaffId: importedSubStaffId,
        periodId: p3.body.id,
        dayOfWeek: 3,
        effectiveFrom: "2026-04-01",
        effectiveTo: "2027-03-31",
      })
      .expect(201);

    // Teacher requests leave 2026-07-01..2026-07-02
    const leaveRes = await request(app.getHttpServer())
      .post("/api/v1/timetable/leaves")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        startDate: "2026-07-01",
        endDate: "2026-07-02",
        reason: "Family travel",
      })
      .expect(201);

    // Overlapping leave request rejected with 409 CONFLICT
    await request(app.getHttpServer())
      .post("/api/v1/timetable/leaves")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        startDate: "2026-07-02",
        endDate: "2026-07-03",
        reason: "Overlap check",
      })
      .expect(409);

    // Teacher cannot approve leave (403)
    await request(app.getHttpServer())
      .post(`/api/v1/timetable/leaves/${leaveRes.body.id}/approve`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({})
      .expect(403);

    // Principal cannot approve their own leave (403)
    const principalLeave = await request(app.getHttpServer())
      .post("/api/v1/timetable/leaves")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        staffProfileId: principalAStaffId,
        startDate: "2026-08-03",
        endDate: "2026-08-04",
        reason: "Conference",
      })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/api/v1/timetable/leaves/${principalLeave.body.id}/approve`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({})
      .expect(403);

    // Principal approves teacher's leave
    await request(app.getHttpServer())
      .post(`/api/v1/timetable/leaves/${leaveRes.body.id}/approve`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ reviewNote: "Approved" })
      .expect(200);

    // Substitute already has own slot on Wednesday P3 -> 409 CONFLICT
    await request(app.getHttpServer())
      .post("/api/v1/timetable/substitutions")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        slotId: wedSlot.body.id,
        substituteDate: "2026-07-01",
        substituteStaffId: importedSubStaffId,
        leaveRequestId: leaveRes.body.id,
      })
      .expect(409);

    // Concurrent substitution saves for freeSubStaffId on wedSlot -> one 201, one 409
    const [sub1, sub2] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/timetable/substitutions")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          slotId: wedSlot.body.id,
          substituteDate: "2026-07-01",
          substituteStaffId: freeSubStaffId,
          leaveRequestId: leaveRes.body.id,
        }),
      request(app.getHttpServer())
        .post("/api/v1/timetable/substitutions")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          slotId: wedSlot.body.id,
          substituteDate: "2026-07-01",
          substituteStaffId: freeSubStaffId,
          leaveRequestId: leaveRes.body.id,
        }),
    ]);
    expect([sub1.status, sub2.status].sort()).toEqual([201, 409]);

    // Later slot edit that tries to assign freeSubStaffId to wedSlot (or shrink effectiveTo before 2026-07-01) -> 409 CONFLICT
    await request(app.getHttpServer())
      .put(`/api/v1/timetable/slots/${wedSlot.body.id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ effectiveTo: "2026-06-30" })
      .expect(409);

    // Revoking the approved leave cancels linked active substitutions while preserving history
    const revoked = await request(app.getHttpServer())
      .post(`/api/v1/timetable/leaves/${leaveRes.body.id}/revoke`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ reviewNote: "Teacher returned early" })
      .expect(200);
    expect(revoked.body.status).toBe("revoked");

    const subsAfterRevoke = await request(app.getHttpServer())
      .get(`/api/v1/timetable/substitutions?leaveRequestId=${leaveRes.body.id}`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(subsAfterRevoke.body).toHaveLength(1);
    expect(subsAfterRevoke.body[0].status).toBe("cancelled");

    // Concurrent approveLeave (for freeSubStaffId) vs createSubstitution (assigning freeSubStaffId on 2026-09-02 Wednesday)
    const freeStaffLeave = await request(app.getHttpServer())
      .post("/api/v1/timetable/leaves")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        staffProfileId: freeSubStaffId,
        startDate: "2026-09-02",
        endDate: "2026-09-02",
        reason: "Personal leave",
      })
      .expect(201);

    const [approveRes, assignRes] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/v1/timetable/leaves/${freeStaffLeave.body.id}/approve`)
        .set("Authorization", `Bearer ${principalA2Token}`)
        .send({}),
      request(app.getHttpServer())
        .post("/api/v1/timetable/substitutions")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          slotId: wedSlot.body.id,
          substituteDate: "2026-09-02",
          substituteStaffId: freeSubStaffId,
          notes: "Confidential admin note",
        }),
    ]);
    // At most one succeeds; the loser gets 409 CONFLICT
    expect([approveRes.status, assignRes.status].sort()).toMatchObject(
      approveRes.status === 200 ? [200, 409] : [201, 409],
    );
    if (approveRes.status === 409) {
      expect(approveRes.body.code).toBe("CONFLICT");
      expect(approveRes.body.conflictingSubstitutions).toHaveLength(1);
    }

    // Role-scoped timetable reads & redaction (student, parent, teacher, deny-by-default custom role)
    // Ensure a substitution exists in sectionA1Id on 2026-09-09 (Wednesday) for redaction test
    if (assignRes.status !== 201) {
      await request(app.getHttpServer())
        .post("/api/v1/timetable/substitutions")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          slotId: wedSlot.body.id,
          substituteDate: "2026-09-09",
          substituteStaffId: freeSubStaffId,
          notes: "Confidential admin note",
        })
        .expect(201);
    }

    // Student sees only sectionA1Id, gets 403 on sectionA2Id, and receives redacted fields
    const studentSlots = await request(app.getHttpServer())
      .get("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${studentAToken}`)
      .expect(200);
    expect(studentSlots.body.length).toBeGreaterThan(0);
    expect(studentSlots.body.every((s: any) => s.sectionId === sectionA1Id)).toBe(true);
    expect(studentSlots.body[0].teacher.designation).toBeUndefined();
    expect(studentSlots.body[0].teacher.isLinkedToUser).toBeUndefined();

    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .expect(403);

    const studentSubs = await request(app.getHttpServer())
      .get("/api/v1/timetable/substitutions")
      .set("Authorization", `Bearer ${studentAToken}`)
      .expect(200);
    expect(studentSubs.body.length).toBeGreaterThan(0);
    expect(studentSubs.body.every((s: any) => s.sectionId === sectionA1Id)).toBe(true);
    expect(studentSubs.body[0].notes).toBeNull();
    expect(studentSubs.body[0].leaveRequestId).toBeNull();
    expect(studentSubs.body[0].assignedByUserId).toBeNull();
    expect(studentSubs.body[0].substituteStaffId).toBeUndefined();

    // Parent sees only linked child's sectionA1Id, gets 403 on sectionA2Id, and receives redacted fields
    const parentSlots = await request(app.getHttpServer())
      .get("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${parentAToken}`)
      .expect(200);
    expect(parentSlots.body.every((s: any) => s.sectionId === sectionA1Id)).toBe(true);
    expect(parentSlots.body[0].teacher.designation).toBeUndefined();

    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}`)
      .set("Authorization", `Bearer ${parentAToken}`)
      .expect(403);

    const parentSubs = await request(app.getHttpServer())
      .get("/api/v1/timetable/substitutions")
      .set("Authorization", `Bearer ${parentAToken}`)
      .expect(200);
    expect(parentSubs.body.every((s: any) => s.sectionId === sectionA1Id)).toBe(true);
    expect(parentSubs.body[0].notes).toBeNull();
    expect(parentSubs.body[0].leaveRequestId).toBeNull();

    // Teacher sees taught sectionA1Id, gets 403 on untaught sectionA2Id
    const teacherSlots = await request(app.getHttpServer())
      .get("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .expect(200);
    expect(teacherSlots.body.every((s: any) => s.sectionId === sectionA1Id)).toBe(true);

    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .expect(403);

    // Other custom role with timetable.slot.read is denied by default (403)
    await request(app.getHttpServer())
      .get("/api/v1/timetable/slots")
      .set("Authorization", `Bearer ${customReaderAToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/v1/timetable/substitutions")
      .set("Authorization", `Bearer ${customReaderAToken}`)
      .expect(403);
  });

  it("grants new timetable permissions to existing schools via RoleService.seedBuiltInRolesForSchool", async () => {
    if (!dbAvailable) return;

    // Remove timetable.slot.write from School B's principal role to simulate pre-16a school
    await prisma.withTenant(schoolBId, async (tx) => {
      const principalRole = await tx.role.findFirstOrThrow({
        where: { schoolId: schoolBId, slug: "principal" },
      });
      const writePerm = await tx.permission.findUniqueOrThrow({
        where: { code: "timetable.slot.write" },
      });
      await tx.rolePermission.deleteMany({
        where: { schoolId: schoolBId, roleId: principalRole.id, permissionId: writePerm.id },
      });
    });

    await roleService.seedBuiltInRolesForSchool(schoolBId);

    const perms = await roleService.getEffectivePermissions(schoolBId, principalBId);
    expect(perms).toContain("timetable.slot.read");
    expect(perms).toContain("timetable.slot.write");
    expect(perms).toContain("timetable.leave.request");
    expect(perms).toContain("timetable.leave.approve");
  });

  it("enforces cross-school isolation and progresseye_app RLS on all 5 timetable tables", async () => {
    if (!dbAvailable) return;

    // School B cannot read School A periods or create slots referencing School A year
    const schoolBPeriods = await request(app.getHttpServer())
      .get("/api/v1/timetable/periods")
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(200);
    expect(schoolBPeriods.body).toHaveLength(0);

    await request(app.getHttpServer())
      .post("/api/v1/timetable/periods")
      .set("Authorization", `Bearer ${principalBToken}`)
      .send({
        academicYearId: yearAId,
        name: "Cross-school Period",
        sortOrder: 1,
        startMinute: 480,
        endMinute: 525,
      })
      .expect(404);

    // Direct progresseye_app RLS check across all 5 tables
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE progresseye_app`);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_school_id', '', true)`);

      for (const table of [
        "timetable_periods",
        "timetable_rooms",
        "timetable_slots",
        "teacher_leave_requests",
        "timetable_substitutions",
      ]) {
        const unsetRows = await tx.$queryRawUnsafe<Array<{ count: string }>>(
          `SELECT COUNT(*)::text AS count FROM "${table}"`,
        );
        expect(Number(unsetRows[0]?.count ?? -1)).toBe(0);
      }

      await tx.$executeRawUnsafe(
        `SELECT set_config('app.current_school_id', '${schoolAId}', true)`,
      );
      for (const table of [
        "timetable_periods",
        "timetable_rooms",
        "timetable_slots",
        "teacher_leave_requests",
        "timetable_substitutions",
      ]) {
        const scopedRows = await tx.$queryRawUnsafe<Array<{ count: string }>>(
          `SELECT COUNT(*)::text AS count FROM "${table}"`,
        );
        expect(Number(scopedRows[0]?.count ?? 0)).toBeGreaterThan(0);
      }
    });
  });
});
