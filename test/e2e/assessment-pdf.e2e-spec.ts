import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import type { Worker } from "bullmq";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { TenantContextService } from "../../src/common/request-context/tenant-context.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { S3StorageService } from "../../src/infra/storage/s3-storage.service";
import { GotenbergService } from "../../src/modules/assessment/infra/gotenberg.service";
import {
  createReportCardWorker,
  executeGenerateReportCardsJob,
  ReportCardQueueService,
} from "../../src/modules/assessment/infra/report-card-worker.processor";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";

jest.setTimeout(90000);

// Valid 1x1 transparent PNG
const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

describe("Phase 17b: School Logo, Hall Tickets & Gotenberg Report Card PDFs E2E (progresseye_app)", () => {
  let app: NestFastifyApplication;
  let adminPrisma: PrismaService;
  let appPrisma: PrismaService;
  let storage: S3StorageService;
  let gotenberg: GotenbergService;
  let reportCardQueue: ReportCardQueueService;
  let reportCardWorker: Worker | null = null;
  let roleService: RoleService;
  let tokenService: TokenService;
  let dbAvailable = false;

  const schoolAId = uuidv7();
  const schoolBId = uuidv7();

  const principalAId = uuidv7();
  const coordinatorAId = uuidv7();
  const teacherA1Id = uuidv7();
  const accountantAId = uuidv7();
  const studentA1UserId = uuidv7();
  const parentA1UserId = uuidv7();
  const principalBId = uuidv7();

  const yearAId = uuidv7();
  const termAId = uuidv7();
  const classA1Id = uuidv7();
  const sectionA1Id = uuidv7();
  const sectionA1BId = uuidv7();
  const subjectMathId = uuidv7();
  const subjectArtId = uuidv7();

  const studentA1Id = uuidv7(); // Section A1
  const studentA2Id = uuidv7(); // Section A1B (different section in same class)

  let principalAToken: string;
  let coordinatorAToken: string;
  let teacherA1Token: string;
  let accountantAToken: string;
  let parentA1Token: string;
  let principalBToken: string;

  let examId: string;
  let esMathA1Id: string;
  let markA1Id: string;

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

    storage = moduleFixture.get(S3StorageService);
    gotenberg = moduleFixture.get(GotenbergService);
    reportCardQueue = moduleFixture.get(ReportCardQueueService);
    roleService = moduleFixture.get(RoleService);
    tokenService = moduleFixture.get(TokenService);

    const redisHost = process.env.REDIS_HOST ?? "localhost";
    const redisPort = Number(process.env.REDIS_PORT ?? "6379");
    reportCardWorker = createReportCardWorker(redisHost, redisPort, appPrisma, storage, gotenberg);

    const pwdHash = await argon2.hash("SecurePass123!");
    await adminPrisma.school.createMany({
      data: [
        { id: schoolAId, slug: `pdf-a-${schoolAId.slice(0, 6)}`, name: "PDF School A" },
        { id: schoolBId, slug: `pdf-b-${schoolBId.slice(0, 6)}`, name: "PDF School B" },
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
      { id: principalAId, email: "p-pdf@test.edu", slug: "principal", twoFa: true },
      { id: coordinatorAId, email: "c-pdf@test.edu", slug: "exam_coordinator" },
      { id: teacherA1Id, email: "t-pdf@test.edu", slug: "teacher" },
      { id: accountantAId, email: "acc-pdf@test.edu", slug: "accountant" },
      { id: studentA1UserId, email: "s-pdf@test.edu", slug: "student" },
      { id: parentA1UserId, email: "par-pdf@test.edu", slug: "parent" },
    ]);
    await seedUsers(schoolBId, [
      { id: principalBId, email: "pb-pdf@test.edu", slug: "principal", twoFa: true },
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
      await tx.schoolClass.create({
        data: { id: classA1Id, schoolId: schoolAId, name: "VIII", sortOrder: 8 },
      });
      await tx.section.createMany({
        data: [
          {
            id: sectionA1Id,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classA1Id,
            name: "A",
            classTeacherUserId: teacherA1Id,
          },
          {
            id: sectionA1BId,
            schoolId: schoolAId,
            academicYearId: yearAId,
            classId: classA1Id,
            name: "B",
          },
        ],
      });
      await tx.subject.createMany({
        data: [
          { id: subjectMathId, schoolId: schoolAId, name: "Mathematics", code: "MATH" },
          { id: subjectArtId, schoolId: schoolAId, name: "Art", code: "ART" },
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
            sectionId: sectionA1BId,
            subjectId: subjectArtId,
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
            admissionNumber: "2026/0101",
            firstName: "Aarav",
            lastName: "Sharma",
            dateOfBirth: new Date("2013-05-01T00:00:00Z"),
            gender: "male",
          },
          {
            id: studentA2Id,
            schoolId: schoolAId,
            admissionNumber: "2026/0102",
            firstName: "Neha",
            lastName: "Verma",
            dateOfBirth: new Date("2013-06-01T00:00:00Z"),
            gender: "female",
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
            sectionId: sectionA1BId,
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
          lastName: "Sharma",
          phone: "+919876543211",
        },
      });
      await tx.studentGuardian.create({
        data: {
          schoolId: schoolAId,
          studentId: studentA1Id,
          guardianId,
          relationship: "father",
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
    accountantAToken = await signToken(schoolAId, accountantAId);
    parentA1Token = await signToken(schoolAId, parentA1UserId);
    principalBToken = await signToken(schoolBId, principalBId);
  });

  afterAll(async () => {
    if (reportCardWorker) {
      await reportCardWorker.close();
    }
    if (dbAvailable) {
      await adminPrisma.school.deleteMany({ where: { id: { in: [schoolAId, schoolBId] } } });
      await appPrisma.$disconnect();
      await adminPrisma.$disconnect();
      await app.close();
    }
  });

  it("rejects SVG school logos and accepts valid PNG uploaded to private S3", async () => {
    if (!dbAvailable) return;

    await request(app.getHttpServer())
      .post("/api/v1/assessment/school-logo/upload-intent")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ contentType: "image/svg+xml" })
      .expect(400);

    const intentRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/school-logo/upload-intent")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ contentType: "image/png" })
      .expect(200);
    const { objectKey } = intentRes.body as { objectKey: string };

    // Upload disguised SVG bytes and verify confirm rejects it
    await storage.putProcessedObject({
      objectKey,
      body: Buffer.from("<svg></svg>", "utf8"),
      contentType: "image/png",
    });
    await request(app.getHttpServer())
      .post("/api/v1/assessment/school-logo/confirm")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ objectKey })
      .expect(400);

    // Upload real PNG and confirm
    const intent2 = await request(app.getHttpServer())
      .post("/api/v1/assessment/school-logo/upload-intent")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ contentType: "image/png" })
      .expect(200);
    await storage.putProcessedObject({
      objectKey: intent2.body.objectKey,
      body: VALID_1X1_PNG,
      contentType: "image/png",
    });
    const confirmRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/school-logo/confirm")
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ objectKey: intent2.body.objectKey })
      .expect(200);
    expect(confirmRes.body.mime).toBe("image/png");
  });

  it("requires released schedule for hall tickets, scopes to student section, and renders real Gotenberg PDF", async () => {
    if (!dbAvailable) return;

    const seedRes = await request(app.getHttpServer())
      .post("/api/v1/assessment/grading-schemes/seed-templates")
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    const schemeId = seedRes.body[0].id as string;

    examId = (
      await request(app.getHttpServer())
        .post("/api/v1/assessment/exams")
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          academicYearId: yearAId,
          termId: termAId,
          gradingSchemeId: schemeId,
          name: "Annual Exam",
          examType: "final",
          weightage: 100,
        })
        .expect(201)
    ).body.id as string;

    esMathA1Id = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${examId}/subjects`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          sectionId: sectionA1Id,
          subjectId: subjectMathId,
          examDate: "2027-03-10",
          startMinute: 540,
          endMinute: 660,
          maxMarks: 100,
          passMarks: 33,
        })
        .expect(201)
    ).body.id as string;

    const esArtA1BId = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${examId}/subjects`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .send({
          sectionId: sectionA1BId,
          subjectId: subjectArtId,
          examDate: "2027-03-12",
          startMinute: 540,
          endMinute: 660,
          maxMarks: 100,
          passMarks: 33,
        })
        .expect(201)
    ).body.id as string;

    // Hall tickets refused before schedule release
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(409);

    // Release schedule
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/release-schedule`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(200);

    // Accountant denied by default
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets`)
      .set("Authorization", `Bearer ${accountantAToken}`)
      .expect(403);

    // Parent sees only linked child's own section (Section A -> Math, NOT Section B -> Art)
    const parentTickets = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(parentTickets.body.tickets).toHaveLength(1);
    expect(parentTickets.body.tickets[0].sectionName).toBe("A");
    expect(parentTickets.body.tickets[0].subjects).toHaveLength(1);
    expect(parentTickets.body.tickets[0].subjects[0].subjectName).toBe("Mathematics");

    // Family PDF requires studentId (1 ticket per request); staff PDF requires sectionId
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets/pdf`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(400);

    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets/pdf`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(400);

    // Render real PDF via Gotenberg (family with studentId; staff with sectionId)
    const pdfRes = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets/pdf?studentId=${studentA1Id}`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect((pdfRes.body as Buffer).subarray(0, 5).toString("ascii")).toBe("%PDF-");

    const staffPdfRes = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/hall-tickets/pdf?sectionId=${sectionA1BId}`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((staffPdfRes.body as Buffer).subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // Enter & lock marks for both sections so we can publish Class VIII
    const m1 = await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${examId}/subjects/${esMathA1Id}/marks`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({
        entries: [
          { studentId: studentA1Id, status: "present", marksObtained: 88, expectedVersion: null },
        ],
      })
      .expect(200);
    markA1Id = m1.body[0].id as string;
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/subjects/${esMathA1Id}/lock`)
      .set("Authorization", `Bearer ${teacherA1Token}`)
      .send({})
      .expect(200);

    await request(app.getHttpServer())
      .put(`/api/v1/assessment/exams/${examId}/subjects/${esArtA1BId}/marks`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({
        entries: [
          { studentId: studentA2Id, status: "present", marksObtained: 77, expectedVersion: null },
        ],
      })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/subjects/${esArtA1BId}/lock`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .send({})
      .expect(200);
  });

  async function waitForReportCardJob(jobId: string): Promise<any> {
    for (let i = 0; i < 60; i++) {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/assessment/report-card-jobs/${jobId}`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .expect(200);
      if (res.body.status === "completed" || res.body.status === "failed") {
        return res.body;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Report card job ${jobId} timed out waiting for real BullMQ worker`);
  }

  it("processes report card PDFs via real BullMQ worker as progresseye_app, serves via signed URL, and invalidates on auto-unpublish and manual unpublish", async () => {
    if (!dbAvailable) return;

    // Publish Class VIII (publishVersion = 1)
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);

    // Enqueue through the API and let the real BullMQ worker finish the job
    const jobRes = await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/report-cards/generate`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(202);
    const jobId = jobRes.body.id as string;

    const completedJob = await waitForReportCardJob(jobId);
    expect(completedJob.status).toBe("completed");
    expect(completedJob.generatedCount).toBe(2);

    // Cross-school isolation: School B gets 404 on job
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/report-card-jobs/${jobId}`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);

    // Accountant denied by default on report card download; parent cannot download unlinked studentA2
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/report-cards/${studentA1Id}/pdf`)
      .set("Authorization", `Bearer ${accountantAToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/report-cards/${studentA2Id}/pdf`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(403);

    // Parent downloads linked child's PDF via signed URL -> verify real %PDF- bytes in MinIO
    const dlRes = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/report-cards/${studentA1Id}/pdf`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    const fetchedPdf = await fetch(dlRes.body.url as string);
    expect(fetchedPdf.ok).toBe(true);
    const pdfBytes = Buffer.from(await fetchedPdf.arrayBuffer());
    expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // Auto-unpublish (moderation approved on published mark) makes existing PDF undownloadable
    const modId = (
      await request(app.getHttpServer())
        .post("/api/v1/assessment/moderations")
        .set("Authorization", `Bearer ${teacherA1Token}`)
        .send({
          examMarkId: markA1Id,
          proposedStatus: "present",
          proposedMarks: 91,
          reason: "Re-totalling",
        })
        .expect(201)
    ).body.id as string;
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/moderations/${modId}/review`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ decision: "approved" })
      .expect(200);

    const afterAutoUnpub = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/report-cards/${studentA1Id}/pdf`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(409);
    expect(afterAutoUnpub.body.code).toBe("RESULTS_NOT_PUBLISHED");

    // Re-publish (publishVersion = 2), re-generate via real worker, verify downloadable, then manual unpublish
    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);
    const job2Id = (
      await request(app.getHttpServer())
        .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/report-cards/generate`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .expect(202)
    ).body.id as string;
    const job2Completed = await waitForReportCardJob(job2Id);
    expect(job2Completed.status).toBe("completed");

    // Stale render from publishVersion 1 must be refused under lock and must NOT overwrite v2 PDF
    const staleOutcome = await executeGenerateReportCardsJob(appPrisma, storage, gotenberg, {
      schoolId: schoolAId,
      jobId,
      examId,
      classId: classA1Id,
      publishVersion: 1,
    });
    expect(staleOutcome.status).toBe("failed");

    const v2StillActive = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/report-cards/${studentA1Id}/pdf`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(200);
    expect(v2StillActive.body.url).toContain(job2Id);

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/unpublish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .send({ reason: "Manual unpublish check" })
      .expect(200);

    const afterManualUnpub = await request(app.getHttpServer())
      .get(`/api/v1/assessment/exams/${examId}/report-cards/${studentA1Id}/pdf`)
      .set("Authorization", `Bearer ${parentA1Token}`)
      .expect(409);
    expect(afterManualUnpub.body.code).toBe("RESULTS_NOT_PUBLISHED");
  });

  it("marks job failed when enqueue fails (503) and allows retrying the failed job", async () => {
    if (!dbAvailable) return;

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/publish`)
      .set("Authorization", `Bearer ${principalAToken}`)
      .expect(200);

    const spy = jest
      .spyOn(reportCardQueue, "enqueueGenerateReportCards")
      .mockRejectedValueOnce(new Error("Redis connection lost"));

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/exams/${examId}/classes/${classA1Id}/report-cards/generate`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(503);
    spy.mockRestore();

    const failedJob = await appPrisma.withTenant(schoolAId, (tx) =>
      tx.reportCardJob.findFirstOrThrow({
        where: { schoolId: schoolAId, examId, classId: classA1Id },
        orderBy: { createdAt: "desc" },
      }),
    );
    expect(failedJob.status).toBe("failed");

    await request(app.getHttpServer())
      .post(`/api/v1/assessment/report-card-jobs/${failedJob.id}/retry`)
      .set("Authorization", `Bearer ${coordinatorAToken}`)
      .expect(202);

    let finished = false;
    for (let i = 0; i < 60; i++) {
      const check = await request(app.getHttpServer())
        .get(`/api/v1/assessment/report-card-jobs/${failedJob.id}`)
        .set("Authorization", `Bearer ${coordinatorAToken}`)
        .expect(200);
      if (check.body.status === "completed") {
        finished = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(finished).toBe(true);
  });

  it("rate limits family hall ticket PDF rendering", async () => {
    if (!dbAvailable) return;

    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/assessment/exams/${examId}/hall-tickets/pdf?studentId=${studentA1Id}`)
        .set("Authorization", `Bearer ${parentA1Token}`);
      if (res.status === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);
  });
});
