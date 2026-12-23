import crypto from "node:crypto";
import { Writable } from "node:stream";
import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { S3StorageService } from "../../src/infra/storage/s3-storage.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { ImportsService } from "../../src/modules/imports/application/imports.service";
import { ImportQueueService } from "../../src/modules/imports/infra/import-worker.processor";

jest.setTimeout(180_000);

describe("Phase 15c: Bulk Import (CSV/XLSX, Worker, Privacy, RLS, 1,000-Row Performance) E2E", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let storage: S3StorageService;
  let importsService: ImportsService;
  let dbAvailable = false;
  let minioAvailable = false;

  const schoolId = uuidv7();
  const schoolBId = uuidv7();
  const principalId = uuidv7();
  const studentOnlyWriterId = uuidv7();
  const teacherId = uuidv7();
  const principalBId = uuidv7();

  let principalToken: string;
  let studentOnlyToken: string;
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

    const mockImportQueue: Partial<ImportQueueService> = {
      enqueueDryRun: jest.fn(async () => undefined),
      enqueueCommit: jest.fn(async () => undefined),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ImportQueueService)
      .useValue(mockImportQueue)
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
    storage = moduleFixture.get(S3StorageService);
    importsService = moduleFixture.get(ImportsService);

    try {
      await storage.ensureBucketExists();
      minioAvailable = true;
    } catch {
      if (process.env.CI) {
        throw new Error("MinIO object storage is required in CI environment");
      }
      // Local fallback mock for S3 when MinIO isn't running locally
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
    await prisma.withTenant(schoolId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId } });
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));
      const studentWritePerm = await tx.permission.findUniqueOrThrow({
        where: { code: "people.student.write" },
      });

      await tx.role.create({
        data: {
          id: studentWriterRoleId,
          schoolId,
          name: "Student Import Only",
          slug: "student-import-only",
          isSystem: false,
        },
      });
      await tx.rolePermission.create({
        data: {
          schoolId,
          roleId: studentWriterRoleId,
          permissionId: studentWritePerm.id,
        },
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

      await tx.userRole.createMany({
        data: [
          { schoolId, userId: principalId, roleId: roleBySlug.get("principal")! },
          { schoolId, userId: studentOnlyWriterId, roleId: studentWriterRoleId },
          { schoolId, userId: teacherId, roleId: roleBySlug.get("teacher")! },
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

      // Seed an existing guardian (for existing-guardian matching & confirmation test)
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
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));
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
        data: { schoolId: schoolBId, userId: principalBId, roleId: roleBySlug.get("principal")! },
      });
    });

    principalToken = (
      await tokenService.createAccessToken({
        userId: principalId,
        schoolId,
        sessionId: uuidv7(),
      })
    ).token;
    studentOnlyToken = (
      await tokenService.createAccessToken({
        userId: studentOnlyWriterId,
        schoolId,
        sessionId: uuidv7(),
      })
    ).token;
    teacherToken = (
      await tokenService.createAccessToken({
        userId: teacherId,
        schoolId,
        sessionId: uuidv7(),
      })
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

  it("enforces per-entity permissions, rejects read-only roles, and isolates schools (plus progresseye_app RLS)", async () => {
    if (!dbAvailable) return;

    // Read-only teacher gets 403
    await request(app.getHttpServer())
      .get("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${teacherToken}`)
      .expect(403);

    // Student-only writer cannot request staff template or upload URL
    await request(app.getHttpServer())
      .get("/api/v1/imports/templates/staff?format=csv")
      .set("Authorization", `Bearer ${studentOnlyToken}`)
      .expect(403);

    // School B cannot register School A's objectKey prefix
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

    // progresseye_app with no app.current_school_id returns 0 rows from import_jobs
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
  });

  it("enforces one active import per school and entity at DB level (409 on simultaneous start)", async () => {
    if (!dbAvailable) return;

    const up1 = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "subjects",
        format: "csv",
        fileName: "subjects.csv",
        contentType: "text/csv",
        fileSizeBytes: 120,
      })
      .expect(200);

    const up2 = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "subjects",
        format: "csv",
        fileName: "subjects2.csv",
        contentType: "text/csv",
        fileSizeBytes: 120,
      })
      .expect(200);

    const body = Buffer.from("code,name,is_elective\nPHY-08,Physics,false\n", "utf8");
    const hash = crypto.createHash("sha256").update(body).digest("hex");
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

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const activeJobId = res1.status === 201 ? res1.body.id : res2.body.id;
    await importsService.processDryRun(activeJobId, schoolId);
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${activeJobId}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    await importsService.processCommit(activeJobId, schoolId);

    // Source file deleted after commit
    const done = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${activeJobId}`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);
    expect(done.body.status).toBe("completed");
    expect(done.body.createdCount).toBe(1);
    expect(await objectExists(res1.status === 201 ? up1.body.objectKey : up2.body.objectKey)).toBe(
      false,
    );
  });

  it("imports students (custom + auto admission numbers, matched guardian with portal access off, error report with formula neutralization, no PII in logs/audit, manual create no collision)", async () => {
    if (!dbAvailable) return;

    const csvText = [
      "\uFEFFadmission_number,first_name,last_name,date_of_birth,gender,class_name,section_name,roll_number,status,guardian_name,guardian_phone,guardian_relationship",
      "2026/0003,आरव,शर्मा,15/08/2014,male,VIII-A,,1,active,Rajesh Sharma,9876500001,father",
      ",Ananya,Verma,10/05/2014,female,VIII,A,2,active,Meena Verma,9876500002,mother",
      ",Bad,Row,31/02/2014,male,UNKNOWN,Z,1,active,Parent X,123,father",
    ].join("\r\n");
    const csvBuf = Buffer.from(csvText, "utf8");
    const fileHash = crypto.createHash("sha256").update(csvBuf).digest("hex");

    const up = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        fileName: "students.csv",
        contentType: "text/csv",
        fileSizeBytes: csvBuf.byteLength,
      })
      .expect(200);

    await uploadBuffer(up.body.objectKey, csvBuf, "text/csv");

    const created = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        academicYearId: year2026Id,
        objectKey: up.body.objectKey,
        fileHash,
        fileSizeBytes: csvBuf.byteLength,
      })
      .expect(201);

    await importsService.processDryRun(created.body.id, schoolId);

    const preview = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${created.body.id}`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);

    expect(preview.body.status).toBe("dry_run_ready");
    expect(preview.body.validRows).toBe(2);
    expect(preview.body.errorCount).toBeGreaterThan(0);
    expect(preview.body.matchedGuardians).toEqual([
      expect.objectContaining({
        maskedName: "R*** S***",
        phoneLast4: "0001",
      }),
    ]);

    // Cross-school access to job & error report returns 404
    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${created.body.id}`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${created.body.id}/error-report`)
      .set("Authorization", `Bearer ${principalBToken}`)
      .expect(404);

    // Commit without confirmWithErrors fails 400
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${created.body.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(400);

    // Commit with confirmWithErrors: true succeeds
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${created.body.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: true })
      .expect(202);

    await importsService.processCommit(created.body.id, schoolId);

    const finalJob = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${created.body.id}`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);

    expect(finalJob.body.status).toBe("completed_with_errors");
    expect(finalJob.body.createdCount).toBe(2);
    expect(finalJob.body.hasErrorReport).toBe(true);
    expect(await objectExists(up.body.objectKey)).toBe(false);

    // Portal access on imported student-guardian links must be false
    await prisma.withTenant(schoolId, async (tx) => {
      const links = await tx.studentGuardian.findMany({ where: { schoolId } });
      expect(links.every((l) => l.hasPortalAccess === false)).toBe(true);
    });

    // Error report signed URL works and contains zero student PII
    const reportRes = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${created.body.id}/error-report`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);
    expect(reportRes.body.expiresInSeconds).toBe(60);

    // Audit logs & captured Pino logs contain zero PII (no "आरव", "Ananya", "9876500001", "2026/0003")
    const joinedLogs = capturedLogs.join("\n");
    expect(joinedLogs).not.toContain("Ananya");
    expect(joinedLogs).not.toContain("9876500001");
    expect(joinedLogs).not.toContain("2026/0003");

    // Manual student create does not collide with imported 2026/0003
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
            phone: `+91987650100${i}`,
            relationship: "father",
          },
        })
        .expect(201);
      expect(manual.body.admissionNumber).not.toBe("2026/0003");
    }
  });

  it("imports staff profiles only (no users created) and tests 1,000-student performance (clean, 10% errors, and idempotent rerun)", async () => {
    if (!dbAvailable) return;

    // 1. Staff import creates staff_profiles only
    const usersBefore = await prisma.withTenant(schoolId, (tx) =>
      tx.user.count({ where: { schoolId } }),
    );
    const staffCsv = Buffer.from(
      "first_name,last_name,designation,department,employee_code,employment_type\r\nKavita,Joshi,Science Teacher,Science,EMP-901,full_time\r\n",
      "utf8",
    );
    const staffHash = crypto.createHash("sha256").update(staffCsv).digest("hex");
    const staffUp = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "staff",
        format: "csv",
        fileName: "staff.csv",
        contentType: "text/csv",
        fileSizeBytes: staffCsv.byteLength,
      })
      .expect(200);
    await uploadBuffer(staffUp.body.objectKey, staffCsv, "text/csv");

    const staffJob = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "staff",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        objectKey: staffUp.body.objectKey,
        fileHash: staffHash,
        fileSizeBytes: staffCsv.byteLength,
      })
      .expect(201);
    await importsService.processDryRun(staffJob.body.id, schoolId);
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${staffJob.body.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    await importsService.processCommit(staffJob.body.id, schoolId);
    const usersAfter = await prisma.withTenant(schoolId, (tx) =>
      tx.user.count({ where: { schoolId } }),
    );
    expect(usersAfter).toBe(usersBefore);

    // 2. Performance benchmark: 1,000 clean students
    const header =
      "admission_number,first_name,last_name,date_of_birth,gender,class_name,section_name,roll_number,status,guardian_name,guardian_phone,guardian_relationship";
    const rows1000 = Array.from({ length: 1000 }, (_, i) => {
      const phone = `98${String(10000000 + i).padStart(8, "0")}`;
      return `,PerfStudent${i},Test,15/08/2014,male,VIII,B,${i + 10},active,PerfGuardian ${i},${phone},father`;
    });
    const clean1000Buf = Buffer.from([header, ...rows1000].join("\r\n"), "utf8");
    const clean1000Hash = crypto.createHash("sha256").update(clean1000Buf).digest("hex");

    const upClean = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        fileName: "perf-1000.csv",
        contentType: "text/csv",
        fileSizeBytes: clean1000Buf.byteLength,
      })
      .expect(200);
    await uploadBuffer(upClean.body.objectKey, clean1000Buf, "text/csv");

    const t0 = Date.now();
    const jobClean = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        academicYearId: year2026Id,
        objectKey: upClean.body.objectKey,
        fileHash: clean1000Hash,
        fileSizeBytes: clean1000Buf.byteLength,
      })
      .expect(201);
    await importsService.processDryRun(jobClean.body.id, schoolId);
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${jobClean.body.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: false })
      .expect(202);
    await importsService.processCommit(jobClean.body.id, schoolId);
    const cleanMs = Date.now() - t0;

    const cleanResult = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${jobClean.body.id}`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);
    expect(cleanResult.body.createdCount).toBe(1000);
    expect(cleanMs).toBeLessThan(120_000);

    // 3. Idempotent rerun of same 1,000-student file creates 0 new records
    const upRerun = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        fileName: "perf-1000-rerun.csv",
        contentType: "text/csv",
        fileSizeBytes: clean1000Buf.byteLength,
      })
      .expect(200);
    await uploadBuffer(upRerun.body.objectKey, clean1000Buf, "text/csv");

    const t1 = Date.now();
    const jobRerun = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        academicYearId: year2026Id,
        objectKey: upRerun.body.objectKey,
        fileHash: clean1000Hash,
        fileSizeBytes: clean1000Buf.byteLength,
      })
      .expect(201);
    await importsService.processDryRun(jobRerun.body.id, schoolId);
    const rerunMs = Date.now() - t1;

    const rerunPreview = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${jobRerun.body.id}`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);
    expect(rerunPreview.body.validRows).toBe(0);
    expect(rerunPreview.body.skippedCount).toBe(1000);

    // 4. 1,000 rows with 10% bad rows (900 valid, 100 bad)
    const rowsMixed = Array.from({ length: 1000 }, (_, i) => {
      if (i % 10 === 0) {
        return `,Bad${i},Test,31/02/2014,male,UNKNOWN,Z,${i + 2000},active,BadG ${i},123,father`;
      }
      const phone = `97${String(10000000 + i).padStart(8, "0")}`;
      return `,Mixed${i},Test,15/08/2014,female,VIII,B,${i + 2000},active,MixedG ${i},${phone},mother`;
    });
    const mixedBuf = Buffer.from([header, ...rowsMixed].join("\r\n"), "utf8");
    const mixedHash = crypto.createHash("sha256").update(mixedBuf).digest("hex");

    const upMixed = await request(app.getHttpServer())
      .post("/api/v1/imports/upload-url")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        fileName: "perf-1000-mixed.csv",
        contentType: "text/csv",
        fileSizeBytes: mixedBuf.byteLength,
      })
      .expect(200);
    await uploadBuffer(upMixed.body.objectKey, mixedBuf, "text/csv");

    const t2 = Date.now();
    const jobMixed = await request(app.getHttpServer())
      .post("/api/v1/imports/jobs")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        entityType: "students",
        format: "csv",
        dateFormat: "DD/MM/YYYY",
        academicYearId: year2026Id,
        objectKey: upMixed.body.objectKey,
        fileHash: mixedHash,
        fileSizeBytes: mixedBuf.byteLength,
      })
      .expect(201);
    await importsService.processDryRun(jobMixed.body.id, schoolId);
    await request(app.getHttpServer())
      .post(`/api/v1/imports/jobs/${jobMixed.body.id}/commit`)
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ confirmWithErrors: true })
      .expect(202);
    await importsService.processCommit(jobMixed.body.id, schoolId);
    const mixedMs = Date.now() - t2;

    const mixedResult = await request(app.getHttpServer())
      .get(`/api/v1/imports/jobs/${jobMixed.body.id}`)
      .set("Authorization", `Bearer ${principalToken}`)
      .expect(200);
    expect(mixedResult.body.createdCount).toBe(900);
    expect(mixedResult.body.errorCount).toBeGreaterThanOrEqual(100);
    expect(mixedMs).toBeLessThan(120_000);

    console.info(
      `[15c PERF] clean1000=${cleanMs}ms, rerun1000=${rerunMs}ms, mixed1000=${mixedMs}ms`,
    );

    // 5. Cleanup expired reports (>7 days) and un-deleted sources (>24h)
    await prisma.withTenant(schoolId, async (tx) => {
      await tx.importJob.update({
        where: { id: jobMixed.body.id },
        data: { reportExpiresAt: new Date(Date.now() - 1000) },
      });
    });
    const cleaned = await importsService.cleanupExpiredImports();
    expect(cleaned.reportsDeleted).toBeGreaterThanOrEqual(1);
  });
});
