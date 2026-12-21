import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { AcademicService } from "../application/academic.service";

describe("AcademicService (Unit)", () => {
  const schoolId = "11111111-1111-4111-8111-111111111111";
  const actorId = "22222222-2222-4222-8222-222222222222";
  const yearId = "33333333-3333-4333-8333-333333333333";
  const otherYearId = "44444444-4444-4444-8444-444444444444";

  function makeService(txMock: Record<string, unknown>) {
    const prismaMock = {
      withTenant: jest.fn(
        async (_s: string, fn: (tx: Record<string, unknown>) => Promise<unknown>) => fn(txMock),
      ),
    };
    return new AcademicService(prismaMock as never);
  }

  it("throws NotFoundException on non-UUID id without hitting Prisma", async () => {
    const service = makeService({});
    await expect(
      service.updateAcademicYear(schoolId, actorId, "not-a-uuid", { name: "2026-27" }),
    ).rejects.toThrow(NotFoundException);
  });

  it("accepts any valid date range and records ACADEMIC_YEAR_CREATE audit log", async () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    const auditCreate = jest.fn().mockResolvedValue({ id: "audit-1" });
    const txMock = {
      academicYear: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: yearId,
          schoolId,
          name: "Calendar 2026",
          startDate: new Date("2026-01-01T00:00:00.000Z"),
          endDate: new Date("2026-12-31T00:00:00.000Z"),
          isCurrent: true,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        }),
      },
      auditLog: { create: auditCreate },
    };
    const service = makeService(txMock);
    const result = await service.createAcademicYear(schoolId, actorId, {
      name: "Calendar 2026",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      isCurrent: true,
    });
    expect(result.startDate).toBe("2026-01-01");
    expect(result.endDate).toBe("2026-12-31");
    expect(result.isCurrent).toBe(true);
    expect(auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "ACADEMIC_YEAR_CREATE",
          resource: "ACADEMIC_YEAR",
        }),
      }),
    );
  });

  it("maps P2002 duplicate error to 409 CONFLICT", async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError("Unique failed", {
      code: "P2002",
      clientVersion: "6.19.3",
    });
    const txMock = {
      schoolClass: {
        create: jest.fn().mockRejectedValue(p2002),
      },
    };
    const service = makeService(txMock);
    await expect(
      service.createClass(schoolId, actorId, { name: "Class VIII", sortOrder: 8 }),
    ).rejects.toThrow(ConflictException);
  });

  it("throws 409 STRUCTURE_IN_USE when deleting an active academic year", async () => {
    const txMock = {
      $queryRaw: jest
        .fn()
        .mockResolvedValue([
          { id: yearId, start_date: new Date(), end_date: new Date(), is_current: true },
        ]),
    };
    const service = makeService(txMock);
    try {
      await service.deleteAcademicYear(schoolId, actorId, yearId);
      throw new Error("Expected deleteAcademicYear to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: ErrorCode.STRUCTURE_IN_USE,
      });
    }
  });

  it("throws 409 CONFLICT when another concurrent activation already cleared current year", async () => {
    const txMock = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([
          { id: yearId, start_date: new Date(), end_date: new Date(), is_current: false },
        ])
        .mockResolvedValueOnce([
          { id: otherYearId, start_date: new Date(), end_date: new Date(), is_current: false },
        ]),
      academicYear: {
        findFirst: jest.fn().mockResolvedValue({ id: otherYearId }),
      },
    };
    const service = makeService(txMock);
    try {
      await service.activateAcademicYear(schoolId, actorId, yearId);
      throw new Error("Expected activateAcademicYear to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: ErrorCode.CONFLICT,
      });
    }
  });

  it("rejects assigning a user without active teacher role with 400 VALIDATION_ERROR", async () => {
    const txMock = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: yearId }]),
      user: {
        findFirst: jest.fn().mockResolvedValue({
          id: actorId,
          firstName: "Asha",
          lastName: "Staff",
          isActive: true,
          deletedAt: null,
          userRoles: [{ role: { slug: "student", deletedAt: null } }],
        }),
      },
    };
    const service = makeService(txMock);
    await expect(
      service.assignSectionTeacher(schoolId, actorId, yearId, { teacherUserId: actorId }),
    ).rejects.toThrow(BadRequestException);
  });

  it("marks inactive, deleted, and role-removed assigned teachers as unavailable without email", async () => {
    const now = new Date();
    const txMock = {
      section: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "55555555-5555-4555-8555-555555555555",
            academicYearId: yearId,
            classId: otherYearId,
            name: "A",
            capacity: 40,
            createdAt: now,
            updatedAt: now,
            academicYear: { name: "2026-27" },
            schoolClass: { name: "VIII" },
            classTeacher: {
              id: actorId,
              firstName: "Meera",
              lastName: "Nair",
              isActive: false,
              deletedAt: null,
              userRoles: [{ role: { slug: "teacher", deletedAt: null } }],
            },
          },
        ]),
      },
    };
    const service = makeService(txMock);
    const [section] = await service.listSections(schoolId, { page: 1, limit: 50 });
    expect(section?.displayName).toBe("VIII-A");
    expect(section?.classTeacher).toEqual({
      id: actorId,
      firstName: "Meera",
      lastName: "Nair",
      isAvailable: false,
      unavailableReason: "inactive",
    });
    expect((section?.classTeacher as unknown as Record<string, unknown>)?.email).toBeUndefined();
  });
});
