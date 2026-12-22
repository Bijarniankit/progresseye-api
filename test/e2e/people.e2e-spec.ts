import fastifyCookie from "@fastify/cookie";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { Test, type TestingModule } from "@nestjs/testing";
import * as argon2 from "argon2";
import request from "supertest";
import { uuidv7 } from "uuidv7";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/infra/prisma/prisma.service";
import { S3StorageService } from "../../src/infra/storage/s3-storage.service";
import { RoleService } from "../../src/modules/identity/application/role.service";
import { TokenService } from "../../src/modules/identity/domain/token.service";
import { PhotoQueueService } from "../../src/modules/people/infra/photo-worker.processor";

jest.setTimeout(60000);

describe("Phase 15b: People (Staff, Students, Guardians, Enrollments, Photos) E2E Suite", () => {
  let app: NestFastifyApplication;
  let prisma: PrismaService;
  let roleService: RoleService;
  let tokenService: TokenService;
  let dbAvailable = false;

  const schoolId = uuidv7();
  const schoolBId = uuidv7();

  const principalId = uuidv7();
  const accountantId = uuidv7();
  const receptionistId = uuidv7();
  const examCoordId = uuidv7();
  const teacher1Id = uuidv7();
  const teacher2Id = uuidv7();
  const studentUser1Id = uuidv7();
  const studentUser2Id = uuidv7();
  const parentUser1Id = uuidv7();
  const parentUser2Id = uuidv7();
  const registrarNo2FaId = uuidv7();

  let principalToken: string;
  let accountantToken: string;
  let receptionistToken: string;
  let examCoordToken: string;
  let teacher1Token: string;
  let teacher2Token: string;
  let student1Token: string;
  let parent1Token: string;
  let parent2Token: string;
  let registrarNo2FaToken: string;

  let year2026Id: string;
  let year2027Id: string;
  let class8Id: string;
  let sec8AId: string;
  let sec8BId: string;
  let sec2027AId: string;

  const enqueuedJobs: Array<{ schoolId: string; studentId: string; intentId: string }> = [];
  const capturedLogs: string[] = [];

  beforeAll(async () => {
    const mockStorage: Partial<S3StorageService> = {
      createPresignedPhotoPost: jest.fn(async ({ objectKey, contentType, maxSizeBytes }) => ({
        url: "http://minio.local/progresseye-private",
        fields: { key: objectKey, "Content-Type": contentType },
        maxSizeBytes: maxSizeBytes ?? 5 * 1024 * 1024,
        expiresInSeconds: 300,
      })),
      getSignedPhotoReadUrl: jest.fn(
        async (objectKey: string) =>
          `http://minio.local/progresseye-private/${objectKey}?X-Amz-Signature=shortlivedsecret`,
      ),
      deleteObject: jest.fn(async () => undefined),
    };

    const mockPhotoQueue: Partial<PhotoQueueService> = {
      enqueuePhotoProcessing: jest.fn(async (payload) => {
        enqueuedJobs.push(payload);
      }),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(S3StorageService)
      .useValue(mockStorage)
      .overrideProvider(PhotoQueueService)
      .useValue(mockPhotoQueue)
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
        { id: schoolId, name: "People School A", slug: `people-a-${schoolId.slice(0, 8)}` },
        { id: schoolBId, name: "People School B", slug: `people-b-${schoolBId.slice(0, 8)}` },
      ],
    });

    await roleService.seedBuiltInRolesForSchool(schoolId);
    await roleService.seedBuiltInRolesForSchool(schoolBId);

    const registrarRoleId = uuidv7();
    await prisma.withTenant(schoolId, async (tx) => {
      const roles = await tx.role.findMany({ where: { schoolId } });
      const roleBySlug = new Map(roles.map((r) => [r.slug, r.id]));

      const studentWritePerm = await tx.permission.findUniqueOrThrow({
        where: { code: "people.student.write" },
      });
      await tx.role.create({
        data: {
          id: registrarRoleId,
          schoolId,
          name: "Registrar",
          slug: "registrar_custom",
          isSystem: false,
        },
      });
      await tx.rolePermission.create({
        data: { schoolId, roleId: registrarRoleId, permissionId: studentWritePerm.id },
      });

      const usersToCreate = [
        {
          id: principalId,
          email: "principal@people.edu",
          firstName: "Priya",
          lastName: "Principal",
          isTwoFactorEnabled: true,
          roleId: roleBySlug.get("principal")!,
        },
        {
          id: accountantId,
          email: "accountant@people.edu",
          firstName: "Asha",
          lastName: "Accountant",
          isTwoFactorEnabled: true,
          roleId: roleBySlug.get("accountant")!,
        },
        {
          id: receptionistId,
          email: "receptionist@people.edu",
          firstName: "Riya",
          lastName: "Reception",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("receptionist")!,
        },
        {
          id: examCoordId,
          email: "exam@people.edu",
          firstName: "Esha",
          lastName: "Exam",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("exam_coordinator")!,
        },
        {
          id: teacher1Id,
          email: "teacher1@people.edu",
          firstName: "Tara",
          lastName: "One",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("teacher")!,
        },
        {
          id: teacher2Id,
          email: "teacher2@people.edu",
          firstName: "Tanu",
          lastName: "Two",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("teacher")!,
        },
        {
          id: studentUser1Id,
          email: "stu1@people.edu",
          firstName: "Aarav",
          lastName: "Stu",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("student")!,
        },
        {
          id: studentUser2Id,
          email: "stu2@people.edu",
          firstName: "Diya",
          lastName: "Stu",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("student")!,
        },
        {
          id: parentUser1Id,
          email: "parent1@people.edu",
          firstName: "Kiran",
          lastName: "Parent",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("parent")!,
        },
        {
          id: parentUser2Id,
          email: "parent2@people.edu",
          firstName: "Mohan",
          lastName: "Parent",
          isTwoFactorEnabled: false,
          roleId: roleBySlug.get("parent")!,
        },
        {
          id: registrarNo2FaId,
          email: "reg@people.edu",
          firstName: "Reg",
          lastName: "No2FA",
          isTwoFactorEnabled: false,
          roleId: registrarRoleId,
        },
      ];

      for (const u of usersToCreate) {
        await tx.user.create({
          data: {
            id: u.id,
            schoolId,
            email: u.email,
            passwordHash,
            firstName: u.firstName,
            lastName: u.lastName,
            emailVerifiedAt: new Date(),
            isActive: true,
            isTwoFactorEnabled: u.isTwoFactorEnabled,
          },
        });
        await tx.userRole.create({ data: { schoolId, userId: u.id, roleId: u.roleId } });
      }
    });

    const issue = async (userId: string) => {
      const { token } = await tokenService.createAccessToken({
        userId,
        schoolId,
        sessionId: uuidv7(),
      });
      return token;
    };

    principalToken = await issue(principalId);
    accountantToken = await issue(accountantId);
    receptionistToken = await issue(receptionistId);
    examCoordToken = await issue(examCoordId);
    teacher1Token = await issue(teacher1Id);
    teacher2Token = await issue(teacher2Id);
    student1Token = await issue(studentUser1Id);
    parent1Token = await issue(parentUser1Id);
    parent2Token = await issue(parentUser2Id);
    registrarNo2FaToken = await issue(registrarNo2FaId);

    // Seed academic structures via API
    const y26 = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        name: "AY 2026-27",
        startDate: "2026-04-01",
        endDate: "2027-03-31",
        isCurrent: true,
      });
    year2026Id = y26.body.id;

    const y27 = await request(app.getHttpServer())
      .post("/api/v1/academic/years")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        name: "AY 2027-28",
        startDate: "2027-04-01",
        endDate: "2028-03-31",
        isCurrent: false,
      });
    year2027Id = y27.body.id;

    const cls8 = await request(app.getHttpServer())
      .post("/api/v1/academic/classes")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({ name: "VIII", code: "8", sortOrder: 8 });
    class8Id = cls8.body.id;

    const s8A = await request(app.getHttpServer())
      .post("/api/v1/academic/sections")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        academicYearId: year2026Id,
        classId: class8Id,
        name: "A",
        capacity: 40,
        classTeacherUserId: teacher1Id,
      });
    sec8AId = s8A.body.id;

    const s8B = await request(app.getHttpServer())
      .post("/api/v1/academic/sections")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        academicYearId: year2026Id,
        classId: class8Id,
        name: "B",
        capacity: 40,
        classTeacherUserId: teacher2Id,
      });
    sec8BId = s8B.body.id;

    const s27A = await request(app.getHttpServer())
      .post("/api/v1/academic/sections")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        academicYearId: year2027Id,
        classId: class8Id,
        name: "A",
        capacity: 40,
        classTeacherUserId: teacher2Id,
      });
    sec2027AId = s27A.body.id;
  });

  afterAll(async () => {
    if (dbAvailable && prisma) {
      await prisma.school.deleteMany({ where: { id: { in: [schoolId, schoolBId] } } });
    }
    await app?.close();
  });

  it("enforces 2FA on people.student.write and tests reseed keeping built-in people grants", async () => {
    if (!dbAvailable) return;

    const resNo2Fa = await request(app.getHttpServer())
      .post("/api/v1/people/students")
      .set("Authorization", `Bearer ${registrarNo2FaToken}`)
      .send({});
    expect(resNo2Fa.status).toBe(403);
    expect(resNo2Fa.body.code).toBe("TWO_FACTOR_REQUIRED");

    await roleService.seedBuiltInRolesForSchool(schoolBId);
    const parentPerms = await roleService.getEffectivePermissions(schoolId, parentUser1Id);
    expect(parentPerms).toContain("people.student.read");
  });

  it("enforces staff field visibility between people.staff.read and people.staff.write", async () => {
    if (!dbAvailable) return;

    const created = await request(app.getHttpServer())
      .post("/api/v1/people/staff")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        userId: teacher1Id,
        firstName: "Tara",
        lastName: "One",
        employeeCode: "EMP-101",
        designation: "Senior Teacher",
        department: "Science",
        employmentType: "full_time",
        joiningDate: "2024-06-01",
        qualifications: [{ degree: "M.Sc", year: 2019 }],
        notes: "Private HR note",
      });
    expect(created.status).toBe(201);
    expect(created.body.employmentType).toBe("full_time");

    const readOnly = await request(app.getHttpServer())
      .get(`/api/v1/people/staff/${created.body.id}`)
      .set("Authorization", `Bearer ${accountantToken}`);
    expect(readOnly.status).toBe(200);
    expect(readOnly.body.firstName).toBe("Tara");
    expect(readOnly.body.designation).toBe("Senior Teacher");
    expect(readOnly.body.department).toBe("Science");
    expect(readOnly.body.employmentType).toBeNull();
    expect(readOnly.body.joiningDate).toBeNull();
    expect(readOnly.body.qualifications).toBeNull();
    expect(readOnly.body.notes).toBeNull();
  });

  it("allocates sequential admission numbers across 20 parallel creates without duplicates or holes on failed create", async () => {
    if (!dbAvailable) return;

    const parallel = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        request(app.getHttpServer())
          .post("/api/v1/people/students")
          .set("Authorization", `Bearer ${principalToken}`)
          .send({
            firstName: `Parallel${idx}`,
            lastName: "Student",
            dateOfBirth: "2014-01-15",
            gender: "female",
            academicYearId: year2026Id,
            sectionId: sec8AId,
            guardian: {
              firstName: "Guardian",
              lastName: `${idx}`,
              phone: `+9198000000${String(idx).padStart(2, "0")}`,
              relationship: "mother",
            },
          }),
      ),
    );

    expect(parallel.every((r) => r.status === 201)).toBe(true);
    const numbers = parallel.map((r) => r.body.admissionNumber as string).sort();
    expect(new Set(numbers).size).toBe(20);
    expect(numbers[0]).toBe("2026/0001");
    expect(numbers[19]).toBe("2026/0020");

    // Failed create (bad section) must leave no counter hole
    const failed = await request(app.getHttpServer())
      .post("/api/v1/people/students")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        firstName: "Rollback",
        lastName: "Student",
        dateOfBirth: "2014-01-15",
        gender: "male",
        academicYearId: year2026Id,
        sectionId: uuidv7(),
        guardian: {
          firstName: "G",
          lastName: "R",
          phone: "+919999999999",
          relationship: "father",
        },
      });
    expect(failed.status).toBe(400);

    const nextAfterFail = await request(app.getHttpServer())
      .post("/api/v1/people/students")
      .set("Authorization", `Bearer ${principalToken}`)
      .send({
        firstName: "AfterFail",
        lastName: "Student",
        dateOfBirth: "2014-01-15",
        gender: "male",
        academicYearId: year2026Id,
        sectionId: sec8AId,
        guardian: {
          firstName: "G",
          lastName: "Next",
          phone: "+919999999998",
          relationship: "father",
        },
      });
    expect(nextAfterFail.status).toBe(201);
    expect(nextAfterFail.body.admissionNumber).toBe("2026/0021");
  });

  it("enforces role scoping (parent, student, teacher vs all-students roles), parent connection requests, lifecycle, transfers, photos, delete guards, and PII-free audit/logs", async () => {
    if (!dbAvailable) return;

    const stdoutSpy = jest.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      capturedLogs.push(String(chunk));
      return true;
    });

    try {
      // Create Student 1 (linked to studentUser1Id) in Section 8A (teacher1)
      const s1Res = await request(app.getHttpServer())
        .post("/api/v1/people/students")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          userId: studentUser1Id,
          firstName: "AaravSecretName",
          lastName: "Verma",
          dateOfBirth: "2013-07-21",
          gender: "male",
          academicYearId: year2026Id,
          sectionId: sec8AId,
          rollNumber: 1,
          guardian: {
            firstName: "KiranGuard",
            lastName: "Verma",
            phone: "+919111222333",
            relationship: "mother",
          },
        });
      expect(s1Res.status).toBe(201);
      const s1Id = s1Res.body.id as string;
      const s1Adm = s1Res.body.admissionNumber as string;

      // Create Student 2 (linked to studentUser2Id) in Section 8B (teacher2)
      const s2Res = await request(app.getHttpServer())
        .post("/api/v1/people/students")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          userId: studentUser2Id,
          firstName: "DiyaSecretName",
          lastName: "Rao",
          dateOfBirth: "2013-08-12",
          gender: "female",
          academicYearId: year2026Id,
          sectionId: sec8BId,
          rollNumber: 1,
          guardian: {
            firstName: "RaviGuard",
            lastName: "Rao",
            phone: "+919444555666",
            relationship: "father",
          },
        });
      expect(s2Res.status).toBe(201);
      const s2Id = s2Res.body.id as string;

      // Student 1 sees only self
      const stuList = await request(app.getHttpServer())
        .get("/api/v1/people/students")
        .set("Authorization", `Bearer ${student1Token}`);
      expect(stuList.status).toBe(200);
      expect(stuList.body.items.map((x: { id: string }) => x.id)).toEqual([s1Id]);

      // Teacher 1 sees only Section 8A students (includes s1Id, excludes s2Id)
      const t1List = await request(app.getHttpServer())
        .get(`/api/v1/people/students?academicYearId=${year2026Id}`)
        .set("Authorization", `Bearer ${teacher1Token}`);
      expect(t1List.status).toBe(200);
      const t1Ids = t1List.body.items.map((x: { id: string }) => x.id);
      expect(t1Ids).toContain(s1Id);
      expect(t1Ids).not.toContain(s2Id);

      // Teacher 2 sees s2Id in AY 2026-27, not s1Id
      const t2List = await request(app.getHttpServer())
        .get(`/api/v1/people/students?academicYearId=${year2026Id}`)
        .set("Authorization", `Bearer ${teacher2Token}`);
      expect(t2List.status).toBe(200);
      expect(t2List.body.items.map((x: { id: string }) => x.id)).toEqual([s2Id]);

      // Principal, Accountant, Receptionist, Exam Coordinator see all students
      for (const tok of [principalToken, accountantToken, receptionistToken, examCoordToken]) {
        const allRes = await request(app.getHttpServer())
          .get("/api/v1/people/students?limit=50")
          .set("Authorization", `Bearer ${tok}`);
        expect(allRes.status).toBe(200);
        const ids = allRes.body.items.map((x: { id: string }) => x.id);
        expect(ids).toEqual(expect.arrayContaining([s1Id, s2Id]));
      }

      // Parent cannot search student directory
      const parentSearch = await request(app.getHttpServer())
        .get("/api/v1/people/students?search=Aarav")
        .set("Authorization", `Bearer ${parent1Token}`);
      expect(parentSearch.status).toBe(403);

      // Parent connection requests: identical response for matching and non-matching, rate limited after 5
      const matchReq = await request(app.getHttpServer())
        .post("/api/v1/people/parent-requests")
        .set("Authorization", `Bearer ${parent1Token}`)
        .send({ admissionNumber: s1Adm, dateOfBirth: "2013-07-21", relationship: "mother" });
      const missReq = await request(app.getHttpServer())
        .post("/api/v1/people/parent-requests")
        .set("Authorization", `Bearer ${parent1Token}`)
        .send({ admissionNumber: "9999/9999", dateOfBirth: "2010-01-01", relationship: "mother" });
      expect(matchReq.status).toBe(200);
      expect(missReq.status).toBe(200);
      expect(matchReq.body).toEqual(missReq.body);

      // Hit throttle limit (5 per 15 min)
      for (let i = 0; i < 3; i++) {
        await request(app.getHttpServer())
          .post("/api/v1/people/parent-requests")
          .set("Authorization", `Bearer ${parent1Token}`)
          .send({
            admissionNumber: "9999/9998",
            dateOfBirth: "2010-01-01",
            relationship: "mother",
          });
      }
      const throttled = await request(app.getHttpServer())
        .post("/api/v1/people/parent-requests")
        .set("Authorization", `Bearer ${parent1Token}`)
        .send({ admissionNumber: "9999/9997", dateOfBirth: "2010-01-01", relationship: "mother" });
      expect(throttled.status).toBe(429);

      // Staff approves the matching request -> Parent 1 now sees only Student 1
      const reqList = await request(app.getHttpServer())
        .get("/api/v1/people/parent-requests")
        .set("Authorization", `Bearer ${principalToken}`);
      const matchingRow = reqList.body.find(
        (r: { matchedStudentId: string | null }) => r.matchedStudentId === s1Id,
      );
      expect(matchingRow).toBeDefined();

      const approve = await request(app.getHttpServer())
        .post(`/api/v1/people/parent-requests/${matchingRow.id}/review`)
        .set("Authorization", `Bearer ${principalToken}`)
        .send({ decision: "approve" });
      expect(approve.status).toBe(200);
      expect(approve.body.status).toBe("approved");

      const parent1Students = await request(app.getHttpServer())
        .get("/api/v1/people/students")
        .set("Authorization", `Bearer ${parent1Token}`);
      expect(parent1Students.status).toBe(200);
      expect(parent1Students.body.items.map((x: { id: string }) => x.id)).toEqual([s1Id]);

      const parent2Students = await request(app.getHttpServer())
        .get("/api/v1/people/students")
        .set("Authorization", `Bearer ${parent2Token}`);
      expect(parent2Students.status).toBe(200);
      expect(parent2Students.body.items).toEqual([]);

      // Section transfer keeps history and enforces unique roll number per section
      const dupRoll = await request(app.getHttpServer())
        .post(`/api/v1/people/students/${s1Id}/enrollments/transfer`)
        .set("Authorization", `Bearer ${principalToken}`)
        .send({ academicYearId: year2026Id, toSectionId: sec8BId, rollNumber: 1 });
      expect(dupRoll.status).toBe(409);

      const transferOk = await request(app.getHttpServer())
        .post(`/api/v1/people/students/${s1Id}/enrollments/transfer`)
        .set("Authorization", `Bearer ${principalToken}`)
        .send({ academicYearId: year2026Id, toSectionId: sec8BId, rollNumber: 2 });
      expect(transferOk.status).toBe(200);

      const s1Detail = await request(app.getHttpServer())
        .get(`/api/v1/people/students/${s1Id}`)
        .set("Authorization", `Bearer ${principalToken}`);
      expect(s1Detail.body.enrollments).toHaveLength(2);
      expect(
        s1Detail.body.enrollments.some((e: { status: string }) => e.status === "reassigned"),
      ).toBe(true);

      // Photo presigned POST + confirm + scoped signed read URL
      const uploadInit = await request(app.getHttpServer())
        .post(`/api/v1/people/students/${s1Id}/photo/upload-url`)
        .set("Authorization", `Bearer ${principalToken}`)
        .send({ contentType: "image/jpeg" });
      expect(uploadInit.status).toBe(200);
      expect(uploadInit.body.maxSizeBytes).toBe(5 * 1024 * 1024);
      expect(uploadInit.body.fields.key).toContain(`${schoolId}/students/${s1Id}/`);

      const confirm = await request(app.getHttpServer())
        .post(`/api/v1/people/students/${s1Id}/photo/confirm`)
        .set("Authorization", `Bearer ${principalToken}`)
        .send({ intentId: uploadInit.body.intentId });
      expect(confirm.status).toBe(200);
      expect(enqueuedJobs.some((j) => j.intentId === uploadInit.body.intentId)).toBe(true);

      // Simulate worker completion directly in DB so signed read URL scoping is tested
      await prisma.withTenant(schoolId, (tx) =>
        tx.student.update({
          where: { id: s1Id },
          data: {
            photoKey: `${schoolId}/students/${s1Id}/profile-ready.webp`,
            photoThumbKey: `${schoolId}/students/${s1Id}/thumb-ready.webp`,
            photoStatus: "ready",
          },
        }),
      );

      const unlinkedParentPhoto = await request(app.getHttpServer())
        .get(`/api/v1/people/students/${s1Id}/photo-url`)
        .set("Authorization", `Bearer ${parent2Token}`);
      expect(unlinkedParentPhoto.status).toBe(404);

      const linkedParentPhoto = await request(app.getHttpServer())
        .get(`/api/v1/people/students/${s1Id}/photo-url`)
        .set("Authorization", `Bearer ${parent1Token}`);
      expect(linkedParentPhoto.status).toBe(200);
      expect(linkedParentPhoto.body.signedUrl).toContain("X-Amz-Signature=");

      // 15a carryover: deleting section, class, or inactive year with enrollments returns 409 STRUCTURE_IN_USE
      const s2027Student = await request(app.getHttpServer())
        .post("/api/v1/people/students")
        .set("Authorization", `Bearer ${principalToken}`)
        .send({
          firstName: "Year27",
          lastName: "Enrolled",
          dateOfBirth: "2015-03-10",
          gender: "female",
          academicYearId: year2027Id,
          sectionId: sec2027AId,
          guardian: {
            firstName: "G27",
            lastName: "Enrolled",
            phone: "+919777888999",
            relationship: "mother",
          },
        });
      expect(s2027Student.status).toBe(201);

      const delSecWithEnroll = await request(app.getHttpServer())
        .delete(`/api/v1/academic/sections/${sec2027AId}`)
        .set("Authorization", `Bearer ${principalToken}`);
      expect(delSecWithEnroll.status).toBe(409);
      expect(delSecWithEnroll.body.code).toBe("STRUCTURE_IN_USE");

      const delClassWithEnroll = await request(app.getHttpServer())
        .delete(`/api/v1/academic/classes/${class8Id}`)
        .set("Authorization", `Bearer ${principalToken}`);
      expect(delClassWithEnroll.status).toBe(409);
      expect(delClassWithEnroll.body.code).toBe("STRUCTURE_IN_USE");

      const delYearWithEnroll = await request(app.getHttpServer())
        .delete(`/api/v1/academic/years/${year2027Id}`)
        .set("Authorization", `Bearer ${principalToken}`);
      expect(delYearWithEnroll.status).toBe(409);
      expect(delYearWithEnroll.body.code).toBe("STRUCTURE_IN_USE");

      // Audit logs contain zero PII values; captured logs contain zero PII or signed URLs
      const auditRows = await prisma.withTenant(schoolId, (tx) =>
        tx.auditLog.findMany({
          where: {
            schoolId,
            resource: { in: ["STUDENT", "GUARDIAN", "STAFF_PROFILE", "ENROLLMENT"] },
          },
        }),
      );
      const auditSerialized = JSON.stringify(auditRows);
      expect(auditSerialized).not.toContain("AaravSecretName");
      expect(auditSerialized).not.toContain("2013-07-21");
      expect(auditSerialized).not.toContain("+919111222333");
      expect(auditSerialized).not.toContain("KiranGuard");

      const logOutput = capturedLogs.join("\n");
      expect(logOutput).not.toContain("AaravSecretName");
      expect(logOutput).not.toContain("2013-07-21");
      expect(logOutput).not.toContain("+919111222333");
      expect(logOutput).not.toContain("X-Amz-Signature=shortlivedsecret");
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});
