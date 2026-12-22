import { BadRequestException } from "@nestjs/common";
import { S3StorageService } from "../../../infra/storage/s3-storage.service";
import { PeopleService } from "../application/people.service";
import {
  cleanupUnconfirmedPhotoIntents,
  executeProcessPhotoJob,
} from "../infra/photo-worker.processor";

describe("PeopleService & Photo Worker (Unit)", () => {
  const schoolId = "11111111-1111-4111-8111-111111111111";
  const actorUserId = "22222222-2222-4222-8222-222222222222";

  it("hides employment/qualification/notes for people.staff.read and returns them for people.staff.write", async () => {
    const staffRow = {
      id: "33333333-3333-4333-8333-333333333333",
      userId: null,
      firstName: "Meera",
      lastName: "Nair",
      employeeCode: "EMP-01",
      designation: "Math Teacher",
      department: "Mathematics",
      isActive: true,
      employmentType: "full_time",
      joiningDate: new Date("2024-06-01T00:00:00.000Z"),
      qualifications: [{ degree: "M.Sc", year: 2018 }],
      notes: "Confidential HR note",
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
      updatedAt: new Date("2026-04-01T00:00:00.000Z"),
    };

    const tx = {
      staffProfile: {
        findFirst: jest.fn().mockResolvedValue(staffRow),
      },
    };
    const prisma = {
      withTenant: jest.fn((_s: string, fn: (t: typeof tx) => unknown) => fn(tx)),
    } as never;
    const service = new PeopleService(prisma, {} as never, {} as never, {} as never, {} as never);

    const readOnly = await service.getStaff(
      schoolId,
      { userId: actorUserId, roles: ["accountant"], permissions: ["people.staff.read"] },
      staffRow.id,
    );
    expect(readOnly.firstName).toBe("Meera");
    expect(readOnly.designation).toBe("Math Teacher");
    expect(readOnly.employmentType).toBeNull();
    expect(readOnly.joiningDate).toBeNull();
    expect(readOnly.qualifications).toBeNull();
    expect(readOnly.notes).toBeNull();

    const withWrite = await service.getStaff(
      schoolId,
      {
        userId: actorUserId,
        roles: ["principal"],
        permissions: ["people.staff.read", "people.staff.write"],
      },
      staffRow.id,
    );
    expect(withWrite.employmentType).toBe("full_time");
    expect(withWrite.joiningDate).toBe("2024-06-01");
    expect(withWrite.qualifications).toEqual([{ degree: "M.Sc", year: 2018 }]);
    expect(withWrite.notes).toBe("Confidential HR note");
  });

  it("enforces allowed student lifecycle transitions, closes active enrollment on withdrawn, and writes PII-free audit payload", async () => {
    const studentId = "44444444-4444-4444-8444-444444444444";
    const auditPayloads: Array<Record<string, unknown>> = [];
    const tx = {
      student: {
        findFirst: jest.fn().mockResolvedValue({
          id: studentId,
          status: "active",
        }),
        update: jest.fn().mockResolvedValue({
          id: studentId,
          userId: null,
          admissionNumber: "2026/0001",
          firstName: "Aarav",
          lastName: "Sharma",
          dateOfBirth: new Date("2014-05-10T00:00:00.000Z"),
          gender: "male",
          status: "withdrawn",
          photoStatus: "none",
          enrollments: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
      },
      enrollment: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: {
        create: jest.fn((args: { data: { payload: Record<string, unknown> } }) => {
          auditPayloads.push(args.data.payload);
          return Promise.resolve({});
        }),
      },
    };
    const prisma = {
      withTenant: jest.fn((_s: string, fn: (t: typeof tx) => unknown) => fn(tx)),
    } as never;
    const service = new PeopleService(prisma, {} as never, {} as never, {} as never, {} as never);

    const res = await service.transitionStudentStatus(schoolId, actorUserId, studentId, {
      status: "withdrawn",
    });
    expect(res.status).toBe("withdrawn");
    expect(tx.enrollment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "withdrawn" }),
      }),
    );
    expect(JSON.stringify(auditPayloads)).not.toContain("Aarav");
    expect(JSON.stringify(auditPayloads)).not.toContain("2014-05-10");

    tx.student.findFirst.mockResolvedValueOnce({ id: studentId, status: "graduated" });
    await expect(
      service.transitionStudentStatus(schoolId, actorUserId, studentId, { status: "active" }),
    ).rejects.toThrow(BadRequestException);
  });

  it("deletes rejected/oversized photo upload in worker and cleans up expired unconfirmed intents", async () => {
    const intentId = "55555555-5555-4555-8555-555555555555";
    const studentId = "44444444-4444-4444-8444-444444444444";
    const objectKey = `${schoolId}/students/${studentId}/raw-abc.jpg`;

    const tx = {
      photoUploadIntent: {
        findFirst: jest.fn().mockResolvedValue({
          id: intentId,
          schoolId,
          studentId,
          objectKey,
          status: "confirmed",
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      student: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      withTenant: jest.fn((_s: string, fn: (t: typeof tx) => unknown) => fn(tx)),
      photoUploadIntent: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "66666666-6666-4666-8666-666666666666",
            schoolId,
            studentId,
            objectKey: `${schoolId}/students/${studentId}/raw-expired.jpg`,
            status: "pending",
          },
        ]),
      },
    } as never;

    const deleteObject = jest.fn().mockResolvedValue(undefined);
    const storage = {
      getObjectBuffer: jest.fn().mockResolvedValue({
        buffer: Buffer.from("<svg></svg>"),
        contentLength: 11,
      }),
      deleteObject,
    } as unknown as S3StorageService;

    const jobResult = await executeProcessPhotoJob(prisma, storage, {
      schoolId,
      studentId,
      intentId,
    });
    expect(jobResult.status).toBe("failed");
    expect(deleteObject).toHaveBeenCalledWith(objectKey);
    expect(tx.student.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { photoStatus: "failed" } }),
    );

    const cleaned = await cleanupUnconfirmedPhotoIntents(prisma, storage);
    expect(cleaned).toBe(1);
    expect(deleteObject).toHaveBeenCalledWith(`${schoolId}/students/${studentId}/raw-expired.jpg`);
  });
});
