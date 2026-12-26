import * as crypto from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { TenantContextService } from "../../src/common/request-context/tenant-context.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
import { getTodayIstDateOnly } from "../../src/modules/attendance/application/attendance.service";
import {
  ensureAttendancePartitions,
  processPendingAttendanceOutbox,
} from "../../src/modules/attendance/infra/attendance-maintenance.processor";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";

jest.setTimeout(60000);

function addDaysUtc(dateOnly: string, delta: number): string {
  const d = new Date(`${dateOnly}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function signPunch(secret: string, timestamp: string, body: unknown): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${JSON.stringify(body)}`, "utf8")
    .digest("hex");
}

describe("Phase 16b: Attendance, Reports, Devices & Outbox E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let appPrisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let redisService: RedisService;
  let dbAvailable = false;

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const teacherA1Id = uuidv7();
  const subjectOnlyTeacherAId = uuidv7();
  const subTeacherAId = uuidv7();
  const studentA1UserId = uuidv7();
  const parentA1UserId = uuidv7();
  const customReaderAId = uuidv7();
  const principalBId = uuidv7();

  const teacherA1StaffId = uuidv7();
  const subjectOnlyTeacherAStaffId = uuidv7();
  const subTeacherAStaffId = uuidv7();

  const yearAId = uuidv7();
  const classAId = uuidv7();
  const sectionA1Id = uuidv7();
  const sectionA2Id = uuidv7();
  const subjectA1Id = uuidv7();
  const period1Id = uuidv7();
  const period2Id = uuidv7();

  const studentA1Id = uuidv7();
  const studentA2Id = uuidv7();
  const studentB1Id = uuidv7();

  let principalAToken: string;
  let teacherA1Token: string;
  let subjectOnlyTeacherAToken: string;
  let subTeacherAToken: string;
  let studentA1Token: string;
  let parentA1Token: string;
  let customReaderAToken: string;
  let principalBToken: string;

  const todayIst = getTodayIstDateOnly();
  const yesterdayStr = addDaysUtc(todayIst, -1);
  const twoDaysAgoStr = addDaysUtc(todayIst, -2);
  const tomorrowStr = addDaysUtc(todayIst, 1);
  const currentYear = Number(todayIst.slice(0, 4));
  const yearStartStr = `${currentYear}-01-01`;
  const yearEndStr = `${currentYear}-12-31`;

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

    // Build restricted progresseye_app connection for worker + RLS verification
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

    await roleService.seedGlobalPermissions();
    const passwordHash = await argon2.hash("Password12345!", { type: argon2.argon2id });

    await prisma.school.createMany({
      data: [
        { id: schoolAId, name: "Attendance School A", slug: `att-a-${schoolAId.slice(0, 8)}` },
        { id: schoolBId, name: "Attendance School B", slug: `att-b-${schoolBId.slice(0, 8)}` },
      ],
    });

    await roleService.seedBuiltInRolesForSchool(schoolAId);
    await roleService.seedBuiltInRolesForSchool(schoolBId);

    await prisma.withTenant(schoolAId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId: schoolAId } });
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));

      const customReadRoleId = uuidv7();
      const attReadPerm = await tx.permission.findUniqueOrThrow({
        where: { code: "attendance.record.read" },
      });
      await tx.role.create({
        data: {
          id: customReadRoleId,
          schoolId: schoolAId,
          name: "Attendance Observer",
          slug: `att_observer_${schoolAId.slice(0, 6)}`,
          isSystem: false,
        },
      });
      await tx.rolePermission.create({
        data: { schoolId: schoolAId, roleId: customReadRoleId, permissionId: attReadPerm.id },
      });

      await tx.user.createMany({
        data: [
          {
            id: principalAId,
            schoolId: schoolAId,
            email: `principal-att-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Principal",
            lastName: "Alpha",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: true,
            emailVerifiedAt: new Date(),
          },
          {
            id: teacherA1Id,
            schoolId: schoolAId,
            email: `teacher1-att-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Asha",
            lastName: "Verma",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: subjectOnlyTeacherAId,
            schoolId: schoolAId,
            email: `subjteacher-att-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Suresh",
            lastName: "Patel",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: subTeacherAId,
            schoolId: schoolAId,
            email: `subteacher-att-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Meera",
            lastName: "Nair",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: studentA1UserId,
            schoolId: schoolAId,
            email: `student1-att-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Kabir",
            lastName: "Sharma",
            passwordHash,
            isActive: true,
            isTwoFactorEnabled: false,
            emailVerifiedAt: new Date(),
          },
          {
            id: parentA1UserId,
            schoolId: schoolAId,
            email: `parent1-att-${schoolAId.slice(0, 6)}@example.com`,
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
            email: `observer-att-${schoolAId.slice(0, 6)}@example.com`,
            firstName: "Custom",
            lastName: "Reader",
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
          { schoolId: schoolAId, userId: teacherA1Id, roleId: roleBySlug.get("teacher")! },
          {
            schoolId: schoolAId,
            userId: subjectOnlyTeacherAId,
            roleId: roleBySlug.get("teacher")!,
          },
          { schoolId: schoolAId, userId: subTeacherAId, roleId: roleBySlug.get("teacher")! },
          { schoolId: schoolAId, userId: studentA1UserId, roleId: roleBySlug.get("student")! },
          { schoolId: schoolAId, userId: parentA1UserId, roleId: roleBySlug.get("parent")! },
          { schoolId: schoolAId, userId: customReaderAId, roleId: customReadRoleId },
        ],
      });

      await tx.staffProfile.createMany({
        data: [
          {
            id: teacherA1StaffId,
            schoolId: schoolAId,
            userId: teacherA1Id,
            firstName: "Asha",
            lastName: "Verma",
            designation: "Teacher",
            isActive: true,
          },
          {
            id: subjectOnlyTeacherAStaffId,
            schoolId: schoolAId,
            userId: subjectOnlyTeacherAId,
            firstName: "Suresh",
            lastName: "Patel",
            designation: "Subject Teacher",
            isActive: true,
          },
          {
            id: subTeacherAStaffId,
            schoolId: schoolAId,
            userId: subTeacherAId,
            firstName: "Meera",
            lastName: "Nair",
            designation: "Substitute Teacher",
            isActive: true,
          },
        ],
      });

      await tx.academicYear.create({
        data: {
          id: yearAId,
          schoolId: schoolAId,
          name: `AY ${currentYear}`,
          startDate: new Date(`${yearStartStr}T00:00:00.000Z`),
          endDate: new Date(`${yearEndStr}T00:00:00.000Z`),
          isCurrent: true,
        },
      });
      await tx.schoolClass.create({
        data: { id: classAId, schoolId: schoolAId, name: "Class 9", sortOrder: 9 },
      });
      await tx.section.createMany({
        data: [
          {
            id: sectionA1Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classAId,
            name: "A",
            classTeacherUserId: teacherA1Id,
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
      await tx.subject.create({
        data: { id: subjectA1Id, schoolId: schoolAId, name: "Science", code: "SCI-9" },
      });
      // Subject-only teacher on sectionA1Id (NOT class teacher)
      await tx.sectionSubject.create({
        data: {
          schoolId: schoolAId,
          sectionId: sectionA1Id,
          subjectId: subjectA1Id,
          teacherUserId: subjectOnlyTeacherAId,
        },
      });

      await tx.timetablePeriod.createMany({
        data: [
          {
            id: period1Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            name: "Period 1",
            sortOrder: 1,
            startMinute: 480,
            endMinute: 525,
          },
          {
            id: period2Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            name: "Period 2",
            sortOrder: 2,
            startMinute: 525,
            endMinute: 570,
          },
        ],
      });

      const slotDay = new Date(`${todayIst}T00:00:00.000Z`).getUTCDay() || 7;
      const subSlotId = uuidv7();
      await tx.timetableSlot.create({
        data: {
          id: subSlotId,
          schoolId: schoolAId,
          academicYearId: yearAId,
          sectionId: sectionA2Id,
          subjectId: subjectA1Id,
          teacherStaffId: subjectOnlyTeacherAStaffId,
          periodId: period1Id,
          dayOfWeek: slotDay,
          effectiveFrom: new Date(`${yearStartStr}T00:00:00.000Z`),
          effectiveTo: new Date(`${yearEndStr}T00:00:00.000Z`),
        },
      });
      // Period 1 slot for teacherA1StaffId in sectionA1Id
      await tx.timetableSlot.create({
        data: {
          schoolId: schoolAId,
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          subjectId: subjectA1Id,
          teacherStaffId: teacherA1StaffId,
          periodId: period1Id,
          dayOfWeek: slotDay,
          effectiveFrom: new Date(`${yearStartStr}T00:00:00.000Z`),
          effectiveTo: new Date(`${yearEndStr}T00:00:00.000Z`),
        },
      });
      // Assign subTeacherAStaffId to cover sectionA2Id Period 1 ONLY on todayIst
      await tx.timetableSubstitution.create({
        data: {
          schoolId: schoolAId,
          slotId: subSlotId,
          periodId: period1Id,
          substituteDate: new Date(`${todayIst}T00:00:00.000Z`),
          substituteStaffId: subTeacherAStaffId,
          assignedByUserId: principalAId,
          status: "assigned",
        },
      });

      await tx.student.createMany({
        data: [
          {
            id: studentA1Id,
            schoolId: schoolAId,
            userId: studentA1UserId,
            admissionNumber: "2026/0101",
            firstName: "Kabir",
            lastName: "Sharma",
            dateOfBirth: new Date("2012-03-15T00:00:00.000Z"),
            gender: "male",
            status: "active",
          },
          {
            id: studentA2Id,
            schoolId: schoolAId,
            admissionNumber: "2026/0102",
            deviceCardId: "CARD-A102",
            firstName: "=CMD", // Deliberate formula-injection test name
            lastName: "Rao",
            dateOfBirth: new Date("2012-07-20T00:00:00.000Z"),
            gender: "female",
            status: "active",
          },
        ],
      });
      await tx.enrollment.createMany({
        data: [
          {
            schoolId: schoolAId,
            studentId: studentA1Id,
            academicYearId: yearAId,
            sectionId: sectionA1Id,
            status: "active",
          },
          {
            schoolId: schoolAId,
            studentId: studentA2Id,
            academicYearId: yearAId,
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
          firstName: "Neha",
          lastName: "Sharma",
          phone: "+919876543211",
        },
      });
      await tx.studentGuardian.create({
        data: {
          schoolId: schoolAId,
          studentId: studentA1Id,
          guardianId,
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
          email: `principal-att-b-${schoolBId.slice(0, 6)}@example.com`,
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
      await tx.student.create({
        data: {
          id: studentB1Id,
          schoolId: schoolBId,
          admissionNumber: "2026/9999",
          firstName: "Other",
          lastName: "School",
          dateOfBirth: new Date("2012-01-01T00:00:00.000Z"),
          gender: "male",
          status: "active",
        },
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
    teacherA1Token = await sign(teacherA1Id, schoolAId);
    subjectOnlyTeacherAToken = await sign(subjectOnlyTeacherAId, schoolAId);
    subTeacherAToken = await sign(subTeacherAId, schoolAId);
    studentA1Token = await sign(studentA1UserId, schoolAId);
    parentA1Token = await sign(parentA1UserId, schoolAId);
    customReaderAToken = await sign(customReaderAId, schoolAId);
    principalBToken = await sign(principalBId, schoolBId);
  });

  afterAll(async () => {
    if (dbAvailable) {
      await prisma.school.deleteMany({
        where: { id: { in: [schoolAId, schoolBId] } },
      });
    }
    await appPrisma?.$disconnect();
    await redisService?.onModuleDestroy();
    await app?.close();
  });

  it("enforces daily/period teacher scope, substitute date+period limits, and rejects future dates for everyone", async () => {
    if (!dbAvailable) return;

    // Future date rejected for principal too (400)
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: tomorrowStr,
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: null }],
      })
      .expect(400);

    // Daily mode: subject-only teacher cannot mark sectionA1Id (403)
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subjectOnlyTeacherAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: null }],
      })
      .expect(403);

    // Substitute can read covered sectionA2Id timetable ONLY on todayIst
    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}&asOfDate=${todayIst}`)
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}&asOfDate=${yesterdayStr}`)
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}&asOfDate=${tomorrowStr}`)
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .expect(403);

    // Substitute can mark daily attendance for sectionA2Id on todayIst (day before/after -> 403/400)
    const subMark = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA2Id, status: "present", expectedVersion: null }],
      })
      .expect(200);
    expect(subMark.body.markedCount).toBe(1);
    expect(subMark.body.records[0].version).toBe(1);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: yesterdayStr,
        entries: [{ studentId: studentA2Id, status: "present", expectedVersion: null }],
      })
      .expect(403);
  });

  it("enforces expectedVersion (409 on stale), clientRequestId idempotency, override audit privacy, and 1 absence outbox event per student/day with cancel/correct", async () => {
    if (!dbAvailable) return;

    // 1. Mark yesterday as absent (principal override) with clientRequestId
    const req1Id = uuidv7();
    const m1 = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: req1Id,
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        overrideReason: "Bus breakdown note with free text",
        entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: null }],
      })
      .expect(200);
    expect(m1.body.deduplicated).toBe(false);
    expect(m1.body.absentOutboxCount).toBe(1);
    expect(m1.body.records[0].version).toBe(1);

    // Retry same clientRequestId -> deduplicated: true, no new writes/events
    const m1Retry = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: req1Id,
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        overrideReason: "Bus breakdown note with free text",
        entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: null }],
      })
      .expect(200);
    expect(m1Retry.body.deduplicated).toBe(true);
    expect(m1Retry.body.absentOutboxCount).toBe(0);

    // Same clientRequestId with DIFFERENT payload or DIFFERENT user -> 409 CONFLICT
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: req1Id,
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        overrideReason: "Bus breakdown note with free text",
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: null }],
      })
      .expect(409);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        clientRequestId: req1Id,
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: null }],
      })
      .expect(409);

    // Audit payload must NOT contain free-text overrideReason
    const overrideAudit = await prisma.withTenant(schoolAId, (tx) =>
      tx.auditLog.findFirst({
        where: { schoolId: schoolAId, action: "ATTENDANCE.OVERRIDE_MARK" },
      }),
    );
    expect(overrideAudit).not.toBeNull();
    expect(JSON.stringify(overrideAudit!.payload)).not.toContain("Bus breakdown");
    expect((overrideAudit!.payload as Record<string, unknown>).hasOverrideReason).toBe(true);

    // Stale expectedVersion (null when already version 1, or wrong version 99) -> 409 CONFLICT
    const stale1 = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        overrideReason: "Retry",
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: null }],
      })
      .expect(409);
    expect(stale1.body.code).toBe("CONFLICT");

    // 2. Changing yesterday from absent -> present cancels the PENDING outbox event
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        overrideReason: "Student arrived",
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: 1 }],
      })
      .expect(200);

    const cancelledOutbox = await prisma.withTenant(schoolAId, (tx) =>
      tx.outboxEvent.findFirst({
        where: {
          schoolId: schoolAId,
          dedupeKey: `absent:${studentA1Id}:${yesterdayStr}`,
        },
      }),
    );
    expect(cancelledOutbox?.status).toBe("CANCELLED");

    // 3. Today: mark absent -> process as progresseye_app -> change to present -> emits CORRECTION event
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: null }],
      })
      .expect(200);

    // Prove raw outbox findMany with NO tenant context under progresseye_app returns 0 rows
    const unscopedAppRows = await appPrisma.outboxEvent.findMany({
      where: { schoolId: schoolAId },
    });
    expect(unscopedAppRows).toHaveLength(0);

    // Worker function as progresseye_app processes PENDING rows via withTenant
    const processed = await processPendingAttendanceOutbox(appPrisma, 50);
    expect(processed).toBeGreaterThanOrEqual(1);

    // Now change today from absent (version 1) -> present -> emits ATTENDANCE.STUDENT_ABSENCE_CORRECTED
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: 1 }],
      })
      .expect(200);

    const correctionEvent = await appPrisma.withTenant(schoolAId, (tx) =>
      tx.outboxEvent.findFirst({
        where: {
          schoolId: schoolAId,
          eventType: "ATTENDANCE.STUDENT_ABSENCE_CORRECTED",
          dedupeKey: `corrected:${studentA1Id}:${todayIst}`,
        },
      }),
    );
    expect(correctionEvent).not.toBeNull();

    // Process correction, then mark absent again -> MUST emit a NEW absence event
    await processPendingAttendanceOutbox(appPrisma, 50);

    const reAbsent = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: 2 }],
      })
      .expect(200);
    expect(reAbsent.body.absentOutboxCount).toBe(1);

    // Concurrent first-time marking of twoDaysAgoStr by two users -> [200, 409], never 500
    const [firstA, firstB] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/attendance/records/bulk")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          clientRequestId: uuidv7(),
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          attendanceDate: twoDaysAgoStr,
          overrideReason: "Concurrent first-time A",
          entries: [{ studentId: studentA1Id, status: "present", expectedVersion: null }],
        }),
      request(app.getHttpServer())
        .post("/api/v1/attendance/records/bulk")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          clientRequestId: uuidv7(),
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          attendanceDate: twoDaysAgoStr,
          overrideReason: "Concurrent first-time B",
          entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: null }],
        }),
    ]);
    expect([firstA.status, firstB.status].sort()).toEqual([200, 409]);
  });

  it("enforces role-scoped reads, period-mode substitute isolation (P1 sub cannot mark P2), and formula-safe exports", async () => {
    if (!dbAvailable) return;

    // Student & Parent scoping
    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA1Id}`)
      .set("Authorization", `Bearer ${studentA1Token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA2Id}`)
      .set("Authorization", `Bearer ${studentA1Token}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA2Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(403);
    await request(app.getHttpServer())
      .get("/api/v1/attendance/records")
      .set("Authorization", `Bearer ${customReaderAToken}`)
      .expect(403);

    // CSV export neutralizes leading '='
    const monthStr = todayIst.slice(0, 7);
    const csvRes = await request(app.getHttpServer())
      .get(
        `/api/v1/attendance/reports/export?academicYearId=${yearAId}&month=${monthStr}&format=csv`,
      )
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(csvRes.text).toContain("'=CMD");

    // Switch to period mode: Period 1 substitute can mark Period 1 (200) but NOT Period 2 (403)
    await request(app.getHttpServer())
      .put("/api/v1/attendance/settings")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ attendanceMode: "period" })
      .expect(200);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: todayIst,
        periodId: period1Id,
        entries: [{ studentId: studentA2Id, status: "present", expectedVersion: null }],
      })
      .expect(200);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: todayIst,
        periodId: period2Id,
        entries: [{ studentId: studentA2Id, status: "present", expectedVersion: null }],
      })
      .expect(403);

    // Period mode: Period 2 absent must NOT create an absence outbox event
    const p2Absent = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        periodId: period2Id,
        overrideReason: "Period 2 check",
        entries: [{ studentId: studentA1Id, status: "absent", expectedVersion: null }],
      })
      .expect(200);
    expect(p2Absent.body.absentOutboxCount).toBe(0);

    // Restore daily mode
    await request(app.getHttpServer())
      .put("/api/v1/attendance/settings")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ attendanceMode: "daily" })
      .expect(200);
  });

  it("authenticates device punches (present only, API card assignment, unknown ID logging, concurrent duplicates via ON CONFLICT, immediate key revoke, and rate limit)", async () => {
    if (!dbAvailable) return;

    // Assign deviceCardId through the API (403 for teacher, 404 for cross-school, 409 for duplicate, 200 to set/clear)
    await request(app.getHttpServer())
      .put(`/api/v1/attendance/students/${studentA1Id}/device-card`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({ deviceCardId: "CARD-A101" })
      .expect(403);

    await request(app.getHttpServer())
      .put(`/api/v1/attendance/students/${studentA1Id}/device-card`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .send({ deviceCardId: "CARD-A101" })
      .expect(404);

    await request(app.getHttpServer())
      .put(`/api/v1/attendance/students/${studentA1Id}/device-card`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ deviceCardId: "CARD-A101" })
      .expect(200);

    // Duplicate card rejected with 409
    await request(app.getHttpServer())
      .put(`/api/v1/attendance/students/${studentA2Id}/device-card`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ deviceCardId: "CARD-A101" })
      .expect(409);

    // Clear studentA2Id card works
    await request(app.getHttpServer())
      .put(`/api/v1/attendance/students/${studentA2Id}/device-card`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ deviceCardId: null })
      .expect(200);

    const reg = await request(app.getHttpServer())
      .post("/api/v1/attendance/devices")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Main Gate RFID", location: "Gate 1" })
      .expect(201);
    const deviceId = reg.body.device.id as string;
    const key1 = reg.body.primarySecret as string;

    const nowTs = String(Math.floor(Date.now() / 1000));

    // Unknown deviceUserId is recorded in attendance_device_unknown_punches without error
    const unknownBody = {
      idempotencyKey: `unk-${uuidv7()}`,
      deviceUserId: "UNKNOWN-CARD-999",
      punchedAt: new Date().toISOString(),
      status: "present",
    };
    const unkRes = await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", signPunch(key1, nowTs, unknownBody))
      .send(unknownBody)
      .expect(200);
    expect(unkRes.body.unknownDeviceUserId).toBe(true);
    expect(unkRes.body.recorded).toBe(false);

    // Concurrent duplicate punches using ON CONFLICT (both 200, 1 false + 1 true, zero transaction aborts)
    const punchBody = {
      idempotencyKey: `punch-${uuidv7()}`,
      deviceUserId: "CARD-A101",
      punchedAt: new Date().toISOString(),
      status: "present",
    };
    const sig = signPunch(key1, nowTs, punchBody);
    const [d1, d2] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/attendance/devices/punch")
        .set("x-school-id", schoolAId)
        .set("x-device-id", deviceId)
        .set("x-device-timestamp", nowTs)
        .set("x-device-signature", sig)
        .send(punchBody),
      request(app.getHttpServer())
        .post("/api/v1/attendance/devices/punch")
        .set("x-school-id", schoolAId)
        .set("x-device-id", deviceId)
        .set("x-device-timestamp", nowTs)
        .set("x-device-signature", sig)
        .send(punchBody),
    ]);
    expect(d1.status).toBe(200);
    expect(d2.status).toBe(200);
    expect([d1.body.deduplicated, d2.body.deduplicated].sort()).toEqual([false, true]);

    // Rotate & immediately revoke secondary key -> key1 immediately returns 401
    await request(app.getHttpServer())
      .post(`/api/v1/attendance/devices/${deviceId}/rotate-key`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/attendance/devices/${deviceId}/revoke-secondary-key`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", sig)
      .send(punchBody)
      .expect(401);

    // Per-device rate limit (600/min): two devices behind the same IP do not exhaust each other's limit
    const reg2 = await request(app.getHttpServer())
      .post("/api/v1/attendance/devices")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Back Gate RFID", location: "Gate 2" })
      .expect(201);
    const device2Id = reg2.body.device.id as string;
    const device2Key = reg2.body.primarySecret as string;

    // Seed Device 1's Redis counter to 600 for current minute
    const redisClient = redisService.getClient();
    const minuteBucket = Math.floor(Date.now() / 60000);
    await redisClient?.set(`attendance:punch:device:${deviceId}:${minuteBucket}`, "600", "EX", 60);

    // Rotate & immediately revoke secondary key on Device 1 (not needed for key2; test key2 on Device 1)
    const rot1 = await request(app.getHttpServer())
      .post(`/api/v1/attendance/devices/${deviceId}/rotate-key`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    const device1NewKey = rot1.body.primarySecret as string;

    // Device 1's 601st punch hits 429
    await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", signPunch(device1NewKey, nowTs, punchBody))
      .send(punchBody)
      .expect(429);

    // Device 2 behind the SAME IP still succeeds with 200
    await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", device2Id)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", signPunch(device2Key, nowTs, punchBody))
      .send(punchBody)
      .expect(200);

    // Bad signatures from an IP are still rate-limited (30/min -> 429)
    let hit429 = false;
    for (let i = 0; i < 35; i++) {
      const r = await request(app.getHttpServer())
        .post("/api/v1/attendance/devices/punch")
        .set("x-school-id", schoolAId)
        .set("x-device-id", device2Id)
        .set("x-device-timestamp", nowTs)
        .set("x-device-signature", "0".repeat(64))
        .send(punchBody);
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  it("creates partitions via SECURITY DEFINER as progresseye_app, verifies ownership + forced RLS on partitions, and rejects direct DDL", async () => {
    if (!dbAvailable) return;

    // progresseye_app CANNOT run raw CREATE TABLE DDL directly
    await expect(
      appPrisma.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "attendance_records_2099_01" PARTITION OF "attendance_records" FOR VALUES FROM ('2099-01-01') TO ('2099-02-01')`,
      ),
    ).rejects.toThrow();

    // ensureAttendancePartitions as progresseye_app succeeds via ensure_attendance_partition
    const created = await ensureAttendancePartitions(
      appPrisma,
      new Date("2027-07-01T00:00:00.000Z"),
      1,
    );
    expect(created).toEqual(["attendance_records_2027_07", "attendance_records_2027_08"]);

    // Verify ownership (progresseye_owner) and forced RLS on new partition
    const meta = await prisma.$queryRaw<
      Array<{ owner: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>
    >`
      SELECT pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      WHERE c.relname = 'attendance_records_2027_07'
    `;
    expect(meta[0]).toEqual({
      owner: "progresseye_owner",
      relrowsecurity: true,
      relforcerowsecurity: true,
    });

    // School B cannot mark School A student
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalBToken}`)
      .send({
        clientRequestId: uuidv7(),
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayIst,
        entries: [{ studentId: studentA1Id, status: "present", expectedVersion: null }],
      })
      .expect(404);

    // Direct progresseye_app RLS check across all attendance tables
    await appPrisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_school_id', '', true)`);
      for (const table of [
        "attendance_records",
        "attendance_devices",
        "attendance_device_punches",
        "attendance_device_unknown_punches",
        "attendance_bulk_requests",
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
        "attendance_records",
        "attendance_devices",
        "attendance_device_punches",
        "attendance_device_unknown_punches",
        "attendance_bulk_requests",
      ]) {
        const scopedRows = await tx.$queryRawUnsafe<Array<{ count: string }>>(
          `SELECT COUNT(*)::text AS count FROM "${table}"`,
        );
        expect(Number(scopedRows[0]?.count ?? 0)).toBeGreaterThan(0);
      }
    });
  });
});
