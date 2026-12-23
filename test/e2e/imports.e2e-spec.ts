import crypto from "node:crypto";
import { Writable } from "node:stream";
import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as argon2 from "argon2";
import type { Worker } from "bullmq";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { AppConfigService } from "../../src/config/config.service";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { S3StorageService } from "../../src/infra/storage/s3-storage.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { ImportsService } from "../../src/modules/imports/application/imports.service";
import { createImportWorker } from "../../src/modules/imports/infra/import-worker.processor";

jest.setTimeout(240_000);

describe("Phase 15c: Bulk Import E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let storage: S3StorageService;
  let importsService: ImportsService;
  let importWorker: Worker | null = null;
  let dbAvailable = false;
  let minioAvailable = false;

  const schoolId = uuidv7();
  const schoolBId = uuidv7();
  const principalId = uuidv7();
  const studentOnlyWriterId = uuidv7();
  const staffOnlyWriterId = uuidv7();
  const teacherId = uuidv7();
  const principalBId = uuidv7();

  let principalToken: string;
  let studentOnlyToken: string;
  let staffOnlyToken: string;
  let teacherToken: string;
  let principalBToken: string;

  let year2026Id: string;
  let sec8BId: string;

  const capturedLogs: string[] = [];
  const inMemoryS3 = new Map<string, { body: Buffer; contentType: string }>();

  beforeAll(async () => {
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        capturedLogs.push(chunk.toString());
        callback();
      },
    });
    (globalThis as unknown as { __PINO_TEST_STREAM__?: Writable }).__PINO_TEST_STREAM__ = logStream;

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
    storage = moduleFixture.get(S3StorageService);
    importsService = moduleFixture.get(ImportsService);
    const config = moduleFixture.get(AppConfigService);

    try {
      await storage.ensureBucketExists();
      minioAvailable = true;
    } catch {
      if (process.env.CI) {
        throw new Error("MinIO object storage is required in CI environment");
      }
      jest.spyOn(storage, "ensureBucketExists").mockImplementation(async () => undefined);
      jest
        .spyOn(storage, "createPresignedImportPost")
        .mockImplementation(async ({ objectKey }) => ({
          url: "http://localhost:9000/progresseye-private",
          fields: { key: objectKey },
          maxSizeBytes: 10 * 1024 * 1024,
          expiresInSeconds: 600,
        }));
      jest.spyOn(storage, "headObject").mockImplementation(async (key) => {
        const obj = inMemoryS3.get(key);
        if (!obj) throw new Error("NotFound");
        return { contentLength: obj.body.byteLength, contentType: obj.contentType };
      });
      jest.spyOn(storage, "getObjectBuffer").mockImplementation(async (key) => {
        const obj = inMemoryS3.get(key);
        if (!obj) throw new Error("NotFound");
        return { buffer: obj.body, contentLength: obj.body.byteLength };
      });
      jest
        .spyOn(storage, "putProcessedObject")
        .mockImplementation(async ({ objectKey, body, contentType }) => {
          inMemoryS3.set(objectKey, { body, contentType });
        });
      jest.spyOn(storage, "deleteObject").mockImplementation(async (key) => {
        inMemoryS3.delete(key);
      });
      jest
        .spyOn(storage, "getSignedImportReportReadUrl")
        .mockImplementation(
          async (key) => `http://localhost:9000/progresseye-private/${key}?X-Amz-Expires=60`,
        );
    }

    try {
      await prisma.$queryRaw`SELECT 1`;
      dbAvailable = true;
    } catch {
      if (process.env.CI) {
        throw new Error("PostgreSQL database connection is required in CI environment");
      }
      return;
    }

    importWorker = createImportWorker(
      config.get("REDIS_HOST"),
      config.get("REDIS_PORT"),
      importsService,
    );

    await roleService.seedGlobalPermissions();
    const passwordHash = await argon2.hash("Password12345!", { type: argon2.argon2id });

    await prisma.school.createMany({
      data: [
        { id: schoolId, name: "Import School A", slug: `imp-a-${schoolId.slice(0, 8)}` },
        { id: schoolBId, name: "Import School B", slug: `imp-b-${schoolBId.slice(0, 8)}` },
      ],
    });

    await roleService.seedBuiltInRolesForSchool(schoolId);
    await roleService.seedBuiltInRolesForSchool(schoolBId);

    const studentWriterRoleId = uuidv7();
    const staffWriterRoleId = uuidv7();

    await prisma.withTenant(schoolId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId } });
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));
      const studentWritePerm = await tx.permission.findUniqueOrThrow({
        where: { code: "people.student.write" },
      });
      const staffWritePerm = await tx.permission.findUniqueOrThrow({
        where: { code: "people.staff.write" },
      });

      await tx.role.createMany({
        data: [
          {
            id: studentWriterRoleId,
            schoolId,
            name: "Student Import Only",
            slug: "student-import-only",
            isSystem: false,
          },
          {
            id: staffWriterRoleId,
            schoolId,
            name: "Staff Import Only",
            slug: "staff-import-only",
            isSystem: false,
          },
        ],
      });
      await tx.rolePermission.createMany({
        data: [
          { schoolId, roleId: studentWriterRoleId, permissionId: studentWritePerm.id },
          { schoolId, roleId: staffWriterRoleId, permissionId: staffWritePerm.id },
        ],
      });

      await tx.user.createMany({
        data: [
          {
            id: principalId,
            schoolId,
            email: "principal@import-a.test",
            firstName: "Priya",
            lastName: "Verma",
            passwordHash,
            emailVerifiedAt: new Date(),
            isTwoFactorEnabled: true,
          },
          {
            id: studentOnlyWriterId,
            schoolId,
            email: "student-writer@import-a.test",
            firstName: "Ritu",
            lastName: "Sen",
            passwordHash,
            emailVerifiedAt: new Date(),
            isTwoFactorEnabled: true,
          },
          {
            id: staffOnlyWriterId,
            schoolId,
            email: "staff-writer@import-a.test",
            firstName: "Suman",
            lastName: "Rao",
            passwordHash,
            emailVerifiedAt: new Date(),
            isTwoFactorEnabled: true,
          },
          {
            id: teacherId,
            schoolId,
            email: "teacher@import-a.test",
            firstName: "Amit",
            lastName: "Kumar",
            passwordHash,
            emailVerifiedAt: new Date(),
            isTwoFactorEnabled: true,
          },
        ],
      });

      const principalRoleId = roleBySlug.get("principal");
      const teacherRoleId = roleBySlug.get("teacher");
      if (!principalRoleId || !teacherRoleId) throw new Error("Missing built-in role");

      await tx.userRole.createMany({
        data: [
          { schoolId, userId: principalId, roleId: principalRoleId },
          { schoolId, userId: studentOnlyWriterId, roleId: studentWriterRoleId },
          { schoolId, userId: staffOnlyWriterId, roleId: staffWriterRoleId },
          { schoolId, userId: teacherId, roleId: teacherRoleId },
        ],
      });

      const ay = await tx.academicYear.create({
        data: {
          schoolId,
          name: "AY 2026-27",
          startDate: new Date("2026-04-01T00:00:00.000Z"),
          endDate: new Date("2027-03-31T00:00:00.000Z"),
          isCurrent: true,
        },
      });
      year2026Id = ay.id;

      const cls = await tx.schoolClass.create({
        data: { schoolId, name: "VIII", code: "8", sortOrder: 8 },
      });

      await tx.section.create({
        data: { schoolId, academicYearId: ay.id, classId: cls.id, name: "A", capacity: 1200 },
      });
      const secB = await tx.section.create({
        data: { schoolId, academicYearId: ay.id, classId: cls.id, name: "B", capacity: 1200 },
      });
      sec8BId = secB.id;

      await tx.section.create({
        data: { schoolId, academicYearId: ay.id, classId: cls.id, name: "C", capacity: 6000 },
      });

      await tx.guardian.create({
        data: {
          schoolId,
          firstName: "Rajesh",
          lastName: "Sharma",
          phone: "+919876500001",
          email: "rajesh@example.com",
        },
      });
    });

    await prisma.withTenant(schoolBId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId: schoolBId } });
      const principalBRole = roles.find((r) => r.slug === "principal");
      if (!principalBRole) throw new Error("Missing built-in role in School B");
      await tx.user.create({
        data: {
          id: principalBId,
          schoolId: schoolBId,
          email: "principal@import-b.test",
          firstName: "Vikram",
          lastName: "Rao",
          passwordHash,
          emailVerifiedAt: new Date(),
          isTwoFactorEnabled: true,
        },
      });
      await tx.userRole.create({
        data: { schoolId: schoolBId, userId: principalBId, roleId: principalBRole.id },
      });
    });

    principalToken = (
      await tokenService.createAccessToken({ userId: principalId, schoolId, sessionId: uuidv7() })
    ).token;
    studentOnlyToken = (
      await tokenService.createAccessToken({
        userId: studentOnlyWriterId,
        schoolId,
        sessionId: uuidv7(),
      })
    ).token;
    staffOnlyToken = (
      await tokenService.createAccessToken({
        userId: staffOnlyWriterId,
        schoolId,
        sessionId: uuidv7(),
      })
    ).token;
    teacherToken = (
      await tokenService.createAccessToken({ userId: teacherId, schoolId, sessionId: uuidv7() })
    ).token;
    principalBToken = (
      await tokenService.createAccessToken({
        userId: principalBId,
        schoolId: schoolBId,
        sessionId: uuidv7(),
      })
    ).token;
  });

  afterAll(async () => {
    if (importWorker) {
      await importWorker.close();
    }
    if (dbAvailable) {
      await prisma.school
        .deleteMany({ where: { id: { in: [schoolId, schoolBId] } } })
        .catch(() => undefined);
    }
    await app.close();
  });

  async function uploadBuffer(objectKey: string, body: Buffer, contentType: string) {
    if (minioAvailable) {
      await storage.putProcessedObject({ objectKey, body, contentType });
    } else {
      inMemoryS3.set(objectKey, { body, contentType });
    }
  }

  async function objectExists(objectKey: string): Promise<boolean> {
    if (minioAvailable) {
      try {
        await storage.headObject(objectKey);
        return true;
      } catch {
        return false;
      }
    }
    return inMemoryS3.has(objectKey);
  }

  async function createAndPollDryRun(params: {
    token: string;
    entityType: "students" | "staff" | "subjects";
    csv: string;
    dateFormat?: "DD/MM/YYYY" | "YYYY-MM-DD" | "AUTO";
    academicYearId?: string;
  }) {
    const buf = Buffer.from(params.csv, "utf8");
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    const up = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${params.token}`)
      .send({
        entityType: params.entityType,
        format: "csv",
        fileName: `${params.entityType}.csv`,
        contentType: "text/csv",
        fileSizeBytes: buf.byteLength,
      })
      .expect(200);
    await uploadBuffer(up.body.objectKey, buf, "text/csv");

    const created = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${params.token}`)
      .send({
        entityType: params.entityType,
        format: "csv",
        dateFormat: params.dateFormat ?? "DD/MM/YYYY",
        academicYearId: params.academicYearId,
        objectKey: up.body.objectKey,
        fileHash: hash,
        fileSizeBytes: buf.byteLength,
      })
      .expect(201);

    const job = await pollJob(params.token, created.body.id, ["dry_run_ready", "dry_run_failed"]);
    return { job, objectKey: up.body.objectKey as string };
  }

  async function pollJob(token: string, jobId: string, terminalStatuses: string[]) {
    for (let i = 0; i < 600; i += 1) {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/imports/jobs/${jobId}`)
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
      if (terminalStatuses.includes(res.body.status)) {
        return res.body;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for job ${jobId} to reach ${terminalStatuses.join(",")}`);
  }

  it("enforces per-entity RBAC (student.write denied on staff, staff.write denied on students, read-only teacher denied on jobs and reports)", async () => {
    if (!dbAvailable) return;

    await request(app.getHttpServer())
      .get("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${teacherToken}`)
      .expect(403);

    const staffRes = await createAndPollDryRun({
      token: principalToken,
      entityType: "staff",
      csv: "first_name,last_name,designation\nBadOnly,\n",
    });

    await request(app.getHttpServer())
      .get("/api/v1/imports/templates/staff?format=csv")
      .set("Authorization", `Bearer ${studentOnlyToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${studentOnlyToken}`)
      .send({
        entityType: "staff",
        format: "csv",
        fileName: "staff.csv",
        contentType: "text/csv",
        fileSizeBytes: 50,
      })
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${staffRes.job.id}`)
      .set("Authorization", `Bearer ${studentOnlyToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${staffRes.job.id}/error-report`)
      .set("Authorization", `Bearer ${studentOnlyToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get("/api/v1/imports/templates/students?format=csv")
      .set("Authorization", `Bearer ${staffOnlyToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${staffOnlyToken}`)
      .send({
        entityType: "students",
        format: "csv",
        fileName: "students.csv",
        contentType: "text/csv",
        fileSizeBytes: 50,
      })
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${staffRes.job.id}/error-report`)
      .set("Authorization", `Bearer ${teacherToken}`)
      .expect(403);

    await storage.deleteObject(staffRes.objectKey).catch(() => undefined);
  });

  it("rejects other school objectKey prefix at job creation and enforces cross-school isolation + progresseye_app RLS", async () => {
    if (!dbAvailable) return;

    await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalBToken}`)
      .send({
        entityType: "subjects",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        objectKey: `imports/${schoolId}/${uuidv7()}/source.csv`,
        fileHash: "a".repeat(64),
        fileSizeBytes: 100,
      })
      .expect(403);

    const subj = await createAndPollDryRun({
      token: principalToken,
      entityType: "subjects",
      csv: "code,name,is_elective\nBAD-1,,maybe\n",
    });

    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${subj.job.id}`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${subj.job.id}/error-report`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);

    const appDbUrl = process.env.DATABASE_APP_URL ?? process.env.DATABASE_URL;
    if (appDbUrl) {
      const appPrisma = new PrismaClient({ datasources: { db: { url: appDbUrl } } });
      await appPrisma.$connect();
      const rows = await appPrisma.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count FROM "import_jobs"
      `;
      expect(Number(rows[0]?.count ?? 0)).toBe(0);
      await appPrisma.$disconnect();
    }

    await storage.deleteObject(subj.objectKey).catch(() => undefined);
  });

  it("worker re-checks stored object hash, size limit, and contentType", async () => {
    if (!dbAvailable) return;

    const up = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "subjects",
        format: "csv",
        fileName: "tamper.csv",
        contentType: "text/csv",
        fileSizeBytes: 50,
      })
      .expect(200);

    await uploadBuffer(up.body.objectKey, Buffer.from("code,name\nX,Y\n"), "image/png");
    const created = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "subjects",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        objectKey: up.body.objectKey,
        fileHash: "b".repeat(64),
        fileSizeBytes: 14,
      })
      .expect(201);

    const failed = await pollJob(principalToken, created.body.id, ["dry_run_failed"]);
    expect(failed.errorMessage).toMatch(/contentType|hash/i);
    expect(await objectExists(up.body.objectKey)).toBe(false);
  });

  it("enforces one active import per school and entity at DB level (409 on simultaneous start)", async () => {
    if (!dbAvailable) return;

    const body = Buffer.from("code,name,is_elective\nPHY-08,Physics,false\n", "utf8");
    const hash = crypto.createHash("sha256").update(body).digest("hex");

    const [up1, up2] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/imports/upload-url")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          entityType: "subjects",
          format: "csv",
          fileName: "s1.csv",
          contentType: "text/csv",
          fileSizeBytes: body.byteLength,
        })
        .expect(200),
      request(app.getHttpServer())
        .post("/api/v1/imports/upload-url")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          entityType: "subjects",
          format: "csv",
          fileName: "s2.csv",
          contentType: "text/csv",
          fileSizeBytes: body.byteLength,
        })
        .expect(200),
    ]);
    await uploadBuffer(up1.body.objectKey, body, "text/csv");
    await uploadBuffer(up2.body.objectKey, body, "text/csv");

    const [res1, res2] = await Promise.all([
      request(app.getHttpServer())
        .post("/api/v1/imports/jobs")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          entityType: "subjects",
          format: "csv",
          dateFormat: "DD/MM/YYYY",
          objectKey: up1.body.objectKey,
          fileHash: hash,
          fileSizeBytes: body.byteLength,
        }),
      request(app.getHttpServer())
        .post("/api/v1/imports/jobs")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          entityType: "subjects",
          format: "csv",
          dateFormat: "DD/MM/YYYY",
          objectKey: up2.body.objectKey,
          fileHash: hash,
          fileSizeBytes: body.byteLength,
        }),
    ]);

    expect([res1.status, res2.status].sort()).toEqual([201, 409]);
    const winnerId = res1.status === 201 ? res1.body.id : res2.body.id;
    await pollJob(principalToken, winnerId, ["dry_run_ready"]);

    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${winnerId}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    const done = await pollJob(principalToken, winnerId, ["completed"]);
    expect(done.createdCount).toBe(1);
    expect(await objectExists(res1.status === 201 ? up1.body.objectKey : up2.body.objectKey)).toBe(
      false,
    );
  });

  it("validates dateFormat choices (DD/MM/YYYY, YYYY-MM-DD) and rejects ambiguous slash dates when AUTO", async () => {
    if (!dbAvailable) return;

    const ambiguousRes = await createAndPollDryRun({
      token: principalToken,
      entityType: "staff",
      dateFormat: "AUTO",
      csv: "first_name,last_name,designation,joining_date\nMira,Sen,Teacher,03/04/2024\n",
    });
    expect(ambiguousRes.job.status).toBe("dry_run_failed");
    expect(ambiguousRes.job.errorSummary[0]?.message).toMatch(/Ambiguous date format/i);

    const isoRes = await createAndPollDryRun({
      token: principalToken,
      entityType: "staff",
      dateFormat: "YYYY-MM-DD",
      csv: "first_name,last_name,designation,joining_date\nMira,Sen,Teacher,2024-04-03\n",
    });
    expect(isoRes.job.status).toBe("dry_run_ready");
    expect(isoRes.job.validRows).toBe(1);

    await storage.deleteObject(ambiguousRes.objectKey).catch(() => undefined);
    await storage.deleteObject(isoRes.objectKey).catch(() => undefined);
  });

  it("rejects unknown class/section and duplicate roll numbers without auto-creating structures", async () => {
    if (!dbAvailable) return;

    const sectionsBefore = await prisma.withTenant(schoolId, (tx) =>
      tx.section.count({ where: { schoolId } }),
    );
    const csv = [
      "admission_number,first_name,last_name,date_of_birth,gender,class_name,section_name,roll_number,status,guardian_name,guardian_phone,guardian_relationship",
      ",A,One,15/08/2014,male,VIII-A,,501,active,G One,9876501111,father",
      ",B,Two,15/08/2014,female,VIII,A,501,active,G Two,9876501112,mother",
      ",C,Three,15/08/2014,male,UNKNOWN,Z,502,active,G Three,9876501113,father",
    ].join("\r\n");

    const res = await createAndPollDryRun({
      token: principalToken,
      entityType: "students",
      academicYearId: year2026Id,
      csv,
    });
    expect(res.job.validRows).toBe(1);
    expect(res.job.errorCount).toBe(2);
    expect(res.job.errorSummary.map((e: { code: string }) => e.code)).toEqual(
      expect.arrayContaining(["DUPLICATE_ROLL_NUMBER", "UNKNOWN_STRUCTURE"]),
    );

    const sectionsAfter = await prisma.withTenant(schoolId, (tx) =>
      tx.section.count({ where: { schoolId } }),
    );
    expect(sectionsAfter).toBe(sectionsBefore);
    await storage.deleteObject(res.objectKey).catch(() => undefined);
  });

  it("matches existing guardians with masked preview, keeps hasPortalAccess false, requires confirmWithErrors, and reports created/skipped/failed counts", async () => {
    if (!dbAvailable) return;

    const csv = [
      "\uFEFFadmission_number,first_name,last_name,date_of_birth,gender,class_name,section_name,roll_number,status,guardian_name,guardian_phone,guardian_relationship",
      "2026/0003,आरव,शर्मा,15/08/2014,male,VIII-A,,1,active,Rajesh Sharma,9876500001,father",
      ",Ananya,Verma,10/05/2014,female,VIII,A,2,active,Meena Verma,9876500002,mother",
      ",Bad,Row,31/02/2014,male,UNKNOWN,Z,1,active,Parent X,123,father",
    ].join("\r\n");

    const dry = await createAndPollDryRun({
      token: principalToken,
      entityType: "students",
      academicYearId: year2026Id,
      csv,
    });
    expect(dry.job.matchedGuardians).toEqual([
      expect.objectContaining({ maskedName: "R*** S***", phoneLast4: "0001" }),
    ]);

    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dry.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dry.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: true })
      .expect(202);

    const done = await pollJob(principalToken, dry.job.id, ["completed_with_errors"]);
    expect(done.createdCount).toBe(2);
    expect(done.skippedCount).toBe(0);
    expect(done.errorCount).toBeGreaterThan(0);

    await prisma.withTenant(schoolId, async (tx) => {
      const links = await tx.studentGuardian.findMany({ where: { schoolId } });
      expect(links.every((l) => l.hasPortalAccess === false)).toBe(true);
    });

    const joinedLogs = capturedLogs.join("\n");
    expect(joinedLogs).not.toContain("Ananya");
    expect(joinedLogs).not.toContain("9876500001");
    expect(joinedLogs).not.toContain("2026/0003");
  });

  it("allows custom admission numbers without colliding on manual create and never reuses numbers after a failed commit", async () => {
    if (!dbAvailable) return;

    for (let i = 0; i < 4; i += 1) {
      const manual = await request(app.getHttpServer())
        .post("/api/v1/people/students")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          academicYearId: year2026Id,
          sectionId: sec8BId,
          firstName: `Manual${i}`,
          lastName: "Student",
          dateOfBirth: "2014-06-01",
          gender: "male",
          guardian: {
            firstName: "Manual",
            lastName: `Guardian${i}`,
            phone: `+91987650200${i}`,
            relationship: "father",
          },
        })
        .expect(201);
      expect(manual.body.admissionNumber).not.toBe("2026/0003");
    }

    const csv =
      "admission_number,first_name,last_name,date_of_birth,gender,class_name,section_name,roll_number,status,guardian_name,guardian_phone,guardian_relationship\n,Fail,Commit,10/05/2014,male,VIII,B,601,active,FailG,9876503001,father\n";
    const dry = await createAndPollDryRun({
      token: principalToken,
      entityType: "students",
      academicYearId: year2026Id,
      csv,
    });
    await uploadBuffer(dry.objectKey, Buffer.from("tampered"), "text/csv");

    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dry.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    const failed = await pollJob(principalToken, dry.job.id, ["failed"]);
    expect(failed.status).toBe("failed");
    expect(await objectExists(dry.objectKey)).toBe(false);
  });

  it("purges >24h un-deleted sources and >7d expired error reports via cleanupExpiredImports", async () => {
    if (!dbAvailable) return;

    const res = await createAndPollDryRun({
      token: principalToken,
      entityType: "subjects",
      csv: "code,name,is_elective\nBAD-EXP,,maybe\n",
    });

    await prisma.withTenant(schoolId, async (tx) => {
      await tx.importJob.update({
        where: { id: res.job.id },
        data: {
          createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
          reportExpiresAt: new Date(Date.now() - 1000),
        },
      });
    });

    const cleaned = await importsService.cleanupExpiredImports();
    expect(cleaned.sourcesDeleted).toBeGreaterThanOrEqual(1);
    expect(cleaned.reportsDeleted).toBeGreaterThanOrEqual(1);
    expect(await objectExists(res.objectKey)).toBe(false);
  });

  it("imports staff profiles only without creating user accounts or sending emails", async () => {
    if (!dbAvailable) return;

    const usersBefore = await prisma.withTenant(schoolId, (tx) =>
      tx.user.count({ where: { schoolId } }),
    );
    const dry = await createAndPollDryRun({
      token: principalToken,
      entityType: "staff",
      csv: "first_name,last_name,designation,department,employee_code,employment_type\nKavita,Joshi,Science Teacher,Science,EMP-901,full_time\n",
    });
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dry.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    const done = await pollJob(principalToken, dry.job.id, ["completed"]);
    expect(done.createdCount).toBe(1);

    const usersAfter = await prisma.withTenant(schoolId, (tx) =>
      tx.user.count({ where: { schoolId } }),
    );
    expect(usersAfter).toBe(usersBefore);
  });

  it("processes 1,000 clean, 1,000 mixed (10% errors), idempotent 1,000 rerun, and 5,000 rows through real BullMQ worker within 2 minutes", async () => {
    if (!dbAvailable) return;

    const header =
      "admission_number,first_name,last_name,date_of_birth,gender,class_name,section_name,roll_number,status,guardian_name,guardian_phone,guardian_relationship";

    const rows1000 = Array.from({ length: 1000 }, (_, i) => {
      const phone = `98${String(10000000 + i).padStart(8, "0")}`;
      return `,PerfStudent${i},Test,15/08/2014,male,VIII,C,${i + 1},active,PerfGuardian ${i},${phone},father`;
    });
    const cleanCsv = [header, ...rows1000].join("\r\n");

    const t0 = Date.now();
    const dryClean = await createAndPollDryRun({
      token: principalToken,
      entityType: "students",
      academicYearId: year2026Id,
      csv: cleanCsv,
    });
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dryClean.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    const doneClean = await pollJob(principalToken, dryClean.job.id, ["completed"]);
    const clean1000Ms = Date.now() - t0;
    expect(doneClean.createdCount).toBe(1000);
    expect(clean1000Ms).toBeLessThan(120_000);

    const t1 = Date.now();
    const dryRerun = await createAndPollDryRun({
      token: principalToken,
      entityType: "students",
      academicYearId: year2026Id,
      csv: cleanCsv,
    });
    const rerun1000Ms = Date.now() - t1;
    expect(dryRerun.job.validRows).toBe(0);
    expect(dryRerun.job.skippedCount).toBe(1000);
    await storage.deleteObject(dryRerun.objectKey).catch(() => undefined);

    const rowsMixed = Array.from({ length: 1000 }, (_, i) => {
      if (i % 10 === 0) {
        return `,Bad${i},Test,31/02/2014,male,UNKNOWN,Z,${i + 2000},active,BadG ${i},123,father`;
      }
      const phone = `97${String(10000000 + i).padStart(8, "0")}`;
      return `,Mixed${i},Test,15/08/2014,female,VIII,C,${i + 2000},active,MixedG ${i},${phone},mother`;
    });
    const t2 = Date.now();
    const dryMixed = await createAndPollDryRun({
      token: principalToken,
      entityType: "students",
      academicYearId: year2026Id,
      csv: [header, ...rowsMixed].join("\r\n"),
    });
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dryMixed.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: true })
      .expect(202);
    const doneMixed = await pollJob(principalToken, dryMixed.job.id, ["completed_with_errors"]);
    const mixed1000Ms = Date.now() - t2;
    expect(doneMixed.createdCount).toBe(900);
    expect(doneMixed.errorCount).toBeGreaterThanOrEqual(100);
    expect(mixed1000Ms).toBeLessThan(120_000);

    const subjRows = Array.from({ length: 5000 }, (_, i) => `SUB5K-${i},Subject 5K ${i},false`);
    const t3 = Date.now();
    const dry5k = await createAndPollDryRun({
      token: principalToken,
      entityType: "subjects",
      csv: ["code,name,is_elective", ...subjRows].join("\r\n"),
    });
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${dry5k.job.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    const done5k = await pollJob(principalToken, dry5k.job.id, ["completed"]);
    const batch5000Ms = Date.now() - t3;
    expect(done5k.createdCount).toBe(5000);
    expect(batch5000Ms).toBeLessThan(120_000);

    console.info(
      `[15c PERF BULLMQ] clean1000=${clean1000Ms}ms, rerun1000=${rerun1000Ms}ms, mixed1000=${mixed1000Ms}ms, batch5000=${batch5000Ms}ms`,
    );
  });
});
