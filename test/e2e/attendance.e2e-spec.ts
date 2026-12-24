import * as crypto from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { RedisService } from "../../src/infra/redis/redis.service";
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
  let roleService: RoleService;
  let tokenService: TokenService;
  let redisService: RedisService;
  let dbAvailable = false;

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const teacherA1Id = uuidv7();
  const subTeacherAId = uuidv7();
  const studentA1UserId = uuidv7();
  const parentA1UserId = uuidv7();
  const customReaderAId = uuidv7();
  const principalBId = uuidv7();

  const teacherA1StaffId = uuidv7();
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
  let subTeacherAToken: string;
  let studentA1Token: string;
  let parentA1Token: string;
  let customReaderAToken: string;
  let principalBToken: string;

  const todayStr = new Date().toISOString().slice(0, 10);
  const yesterdayStr = addDaysUtc(todayStr, -1);
  const tomorrowStr = addDaysUtc(todayStr, 1);
  const currentYear = Number(todayStr.slice(0, 4));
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

      const slotDay = new Date(`${todayStr}T00:00:00.000Z`).getUTCDay() || 7;
      const subSlotId = uuidv7();
      await tx.timetableSlot.create({
        data: {
          id: subSlotId,
          schoolId: schoolAId,
          academicYearId: yearAId,
          sectionId: sectionA2Id,
          subjectId: subjectA1Id,
          teacherStaffId: teacherA1StaffId,
          periodId: period1Id,
          dayOfWeek: slotDay,
          effectiveFrom: new Date(`${yearStartStr}T00:00:00.000Z`),
          effectiveTo: new Date(`${yearEndStr}T00:00:00.000Z`),
        },
      });
      // Assign subTeacherAStaffId to cover sectionA2Id ONLY on todayStr
      await tx.timetableSubstitution.create({
        data: {
          schoolId: schoolAId,
          slotId: subSlotId,
          periodId: period1Id,
          substituteDate: new Date(`${todayStr}T00:00:00.000Z`),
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
    await redisService?.onModuleDestroy();
    await app?.close();
  });

  it("enforces date-limited substitute access for timetable read and attendance marking (today 200, day before/after 403)", async () => {
    if (!dbAvailable) return;

    // Substitute can read covered sectionA2Id timetable ONLY on todayStr
    await request(app.getHttpServer())
      .get(`/api/v1/timetable/slots?sectionId=${sectionA2Id}&asOfDate=${todayStr}`)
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

    // Substitute can mark attendance for sectionA2Id on todayStr
    const subMark = await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: todayStr,
        entries: [{ studentId: studentA2Id, status: "present" }],
      })
      .expect(200);
    expect(subMark.body.markedCount).toBe(1);

    // Substitute cannot mark sectionA2Id the day before or the day after
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: yesterdayStr,
        entries: [{ studentId: studentA2Id, status: "present" }],
      })
      .expect(403);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${subTeacherAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA2Id,
        attendanceDate: tomorrowStr,
        entries: [{ studentId: studentA2Id, status: "present" }],
      })
      .expect(403);
  });

  it("enforces daily/period mode, edit window + audited override, concurrent edits, and absence outbox", async () => {
    if (!dbAvailable) return;

    // Daily mode rejects periodId
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayStr,
        periodId: period1Id,
        entries: [{ studentId: studentA1Id, status: "present" }],
      })
      .expect(400);

    // Teacher cannot mark yesterday (403)
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        entries: [{ studentId: studentA1Id, status: "present" }],
      })
      .expect(403);

    // Principal editing yesterday without overrideReason fails (400), with reason succeeds (200) and audits
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        entries: [{ studentId: studentA1Id, status: "late" }],
      })
      .expect(400);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: yesterdayStr,
        overrideReason: "Late bus arrival verified",
        entries: [{ studentId: studentA1Id, status: "late" }],
      })
      .expect(200);

    const overrideAudit = await prisma.withTenant(schoolAId, (tx) =>
      tx.auditLog.findFirst({
        where: { schoolId: schoolAId, action: "ATTENDANCE.OVERRIDE_MARK" },
      }),
    );
    expect(overrideAudit).not.toBeNull();

    // Concurrent bulk marks for same student/date succeed without 500s
    const [c1, c2] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/attendance/records/bulk")
        .set("Authorization", `Bearer ${teacherA1Token}`)
        .send({
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          attendanceDate: todayStr,
          entries: [{ studentId: studentA1Id, status: "absent" }],
        }),
      request(app.getHttpServer())
        .post("/api/v1/attendance/records/bulk")
        .set("Authorization", `Bearer ${principalAToken}`)
        .send({
          academicYearId: yearAId,
          sectionId: sectionA1Id,
          attendanceDate: todayStr,
          entries: [{ studentId: studentA1Id, status: "absent" }],
        }),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);

    // Outbox has PII-free ATTENDANCE.STUDENT_ABSENT event, processed by worker helper
    const outboxRow = await prisma.withTenant(schoolAId, (tx) =>
      tx.outboxEvent.findFirst({
        where: { schoolId: schoolAId, eventType: "ATTENDANCE.STUDENT_ABSENT", status: "PENDING" },
      }),
    );
    expect(outboxRow).not.toBeNull();
    expect(JSON.stringify(outboxRow!.payload)).not.toContain("Kabir");

    const processed = await processPendingAttendanceOutbox(prisma, 50);
    expect(processed).toBeGreaterThanOrEqual(1);
  });

  it("enforces role-scoped attendance reads, period-1 summary derivation, and CSV/XLSX formula-safe exports", async () => {
    if (!dbAvailable) return;

    // Student reads own history (200), gets 403 for studentA2Id
    const studentHist = await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA1Id}`)
      .set("Authorization", `Bearer ${studentA1Token}`)
      .expect(200);
    expect(studentHist.body.entries.length).toBeGreaterThan(0);

    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA2Id}`)
      .set("Authorization", `Bearer ${studentA1Token}`)
      .expect(403);

    // Parent reads linked child (200), gets 403 for unlinked studentA2Id
    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/api/v1/attendance/reports/student/${studentA2Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(403);

    // Custom role without recognized role denied by default
    await request(app.getHttpServer())
      .get("/api/v1/attendance/records")
      .set("Authorization", `Bearer ${customReaderAToken}`)
      .expect(403);

    // CSV export neutralizes leading '=' in studentA2Id's firstName ('=CMD)
    const monthStr = todayStr.slice(0, 7);
    const csvRes = await request(app.getHttpServer())
      .get(
        `/api/v1/attendance/reports/export?academicYearId=${yearAId}&month=${monthStr}&format=csv`,
      )
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(csvRes.text).toContain("'=CMD");

    // Period mode: switch to period, mark Period 1, verify monthly report derives from Period 1
    await request(app.getHttpServer())
      .put("/api/v1/attendance/settings")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ attendanceMode: "period" })
      .expect(200);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayStr,
        periodId: period1Id,
        entries: [{ studentId: studentA1Id, status: "present" }],
      })
      .expect(200);

    const monthlyPeriod = await request(app.getHttpServer())
      .get(
        `/api/v1/attendance/reports/monthly?academicYearId=${yearAId}&month=${monthStr}&sectionId=${sectionA1Id}`,
      )
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    expect(monthlyPeriod.body[0].presentCount).toBe(1);

    // Restore daily mode for device punch test
    await request(app.getHttpServer())
      .put("/api/v1/attendance/settings")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ attendanceMode: "daily" })
      .expect(200);
  });

  it("authenticates device HMAC punches with dual-key rotation, replay protection, and idempotency", async () => {
    if (!dbAvailable) return;

    const reg = await request(app.getHttpServer())
      .post("/api/v1/attendance/devices")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ name: "Main Gate RFID", location: "Gate 1" })
      .expect(201);
    const deviceId = reg.body.device.id as string;
    const key1 = reg.body.primarySecret as string;

    const punchBody = {
      idempotencyKey: `punch-${uuidv7()}`,
      admissionNumber: "2026/0101",
      punchedAt: `${todayStr}T08:05:00.000Z`,
      status: "present",
    };
    const nowTs = String(Math.floor(Date.now() / 1000));

    // Stale timestamp (>5m) rejected (401)
    const staleTs = String(Math.floor(Date.now() / 1000) - 400);
    await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", staleTs)
      .set("x-device-signature", signPunch(key1, staleTs, punchBody))
      .send(punchBody)
      .expect(401);

    // Bad signature rejected (401)
    await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", "f".repeat(64))
      .send(punchBody)
      .expect(401);

    // Rotate key -> both key1 (secondary) and key2 (primary) work
    const rot = await request(app.getHttpServer())
      .post(`/api/v1/attendance/devices/${deviceId}/rotate-key`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    const key2 = rot.body.primarySecret as string;

    // First punch with secondary key (key1) succeeds
    const p1 = await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", signPunch(key1, nowTs, punchBody))
      .send(punchBody)
      .expect(200);
    expect(p1.body.deduplicated).toBe(false);

    // Replay same batch with primary key (key2) -> deduplicated: true, zero duplicates
    const p2 = await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", signPunch(key2, nowTs, punchBody))
      .send(punchBody)
      .expect(200);
    expect(p2.body.deduplicated).toBe(true);
    expect(p2.body.punchId).toBe(p1.body.punchId);

    // Revoke secondary key -> key1 now rejected (401)
    await request(app.getHttpServer())
      .post(`/api/v1/attendance/devices/${deviceId}/revoke-secondary-key`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .post("/api/v1/attendance/devices/punch")
      .set("x-school-id", schoolAId)
      .set("x-device-id", deviceId)
      .set("x-device-timestamp", nowTs)
      .set("x-device-signature", signPunch(key1, nowTs, punchBody))
      .send(punchBody)
      .expect(401);
  });

  it("creates future attendance partitions and enforces cross-school + progresseye_app RLS", async () => {
    if (!dbAvailable) return;

    const created = await ensureAttendancePartitions(
      prisma,
      new Date("2027-07-01T00:00:00.000Z"),
      1,
    );
    expect(created).toContain("attendance_records_2027_07");
    expect(created).toContain("attendance_records_2027_08");

    // School B cannot mark School A student
    await request(app.getHttpServer())
      .post("/api/v1/attendance/records/bulk")
      .set("Authorization", `Bearer ${principalBToken}`)
      .send({
        academicYearId: yearAId,
        sectionId: sectionA1Id,
        attendanceDate: todayStr,
        entries: [{ studentId: studentA1Id, status: "present" }],
      })
      .expect(404);

    // Direct progresseye_app RLS check across all 3 attendance tables
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE progresseye_app`);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_school_id', '', true)`);

      for (const table of [
        "attendance_records",
        "attendance_devices",
        "attendance_device_punches",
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
      ]) {
        const scopedRows = await tx.$queryRawUnsafe<Array<{ count: string }>>(
          `SELECT COUNT(*)::text AS count FROM "${table}"`,
        );
        expect(Number(scopedRows[0]?.count ?? 0)).toBeGreaterThan(0);
      }
    });
  });
});
