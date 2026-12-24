import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { TimetableService } from "../application/timetable.service";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";

function makePrismaMock(overrides: Record<string, any> = {}) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    academicYear: { findFirst: jest.fn() },
    section: { findFirst: jest.fn() },
    subject: { findFirst: jest.fn() },
    staffProfile: { findFirst: jest.fn() },
    timetablePeriod: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    timetableRoom: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    timetableSlot: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), count: jest.fn() },
    teacherLeaveRequest: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    timetableSubstitution: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      count: jest.fn(),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    ...overrides,
  };

  return {
    tx,
    prisma: {
      withTenant: jest.fn(async (_schoolId: string, fn: (t: any) => Promise<any>) => fn(tx)),
    } as any,
  };
}

describe("TimetableService", () => {
  it("throws 404 NotFoundException for non-UUID resource IDs", async () => {
    const { prisma } = makePrismaMock();
    const service = new TimetableService(prisma);

    await expect(service.deletePeriod(UUID_1, UUID_2, "not-a-uuid")).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.deleteRoom(UUID_1, UUID_2, "not-a-uuid")).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.deleteSlot(UUID_1, UUID_2, "not-a-uuid")).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.approveLeave(UUID_1, UUID_2, "not-a-uuid", {})).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.cancelSubstitution(UUID_1, UUID_2, "not-a-uuid")).rejects.toThrow(
      NotFoundException,
    );
  });

  it("blocks self-approval, self-rejection, and self-revocation with 403 Forbidden", async () => {
    const { prisma, tx } = makePrismaMock();
    tx.teacherLeaveRequest.findFirst.mockResolvedValue({
      id: UUID_3,
      schoolId: UUID_1,
      staffProfileId: UUID_4,
      requestedByUserId: UUID_2,
      status: "pending",
      staffProfile: { userId: UUID_2, firstName: "Anita", lastName: "Rao" },
    });

    const service = new TimetableService(prisma);

    await expect(service.approveLeave(UUID_1, UUID_2, UUID_3, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.rejectLeave(UUID_1, UUID_2, UUID_3, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.revokeLeave(UUID_1, UUID_2, UUID_3, {})).rejects.toThrow(
      ForbiddenException,
    );
  });

  it("cancels linked assigned substitutions when a leave is revoked or cancelled", async () => {
    const { prisma, tx } = makePrismaMock();
    const now = new Date("2026-06-01T00:00:00.000Z");
    tx.teacherLeaveRequest.findFirst.mockResolvedValue({
      id: UUID_3,
      schoolId: UUID_1,
      staffProfileId: UUID_4,
      requestedByUserId: "99999999-9999-4999-8999-999999999999",
      startDate: now,
      endDate: now,
      reason: "Medical",
      status: "approved",
      reviewedByUserId: UUID_2,
      reviewedAt: now,
      reviewNote: null,
      createdAt: now,
      updatedAt: now,
      staffProfile: {
        userId: "99999999-9999-4999-8999-999999999999",
        firstName: "Anita",
        lastName: "Rao",
      },
    });
    tx.teacherLeaveRequest.update.mockImplementation(async ({ data }: any) => ({
      id: UUID_3,
      schoolId: UUID_1,
      staffProfileId: UUID_4,
      requestedByUserId: "99999999-9999-4999-8999-999999999999",
      startDate: now,
      endDate: now,
      reason: "Medical",
      status: data.status,
      reviewedByUserId: UUID_2,
      reviewedAt: now,
      reviewNote: null,
      createdAt: now,
      updatedAt: now,
      staffProfile: { firstName: "Anita", lastName: "Rao" },
    }));
    tx.timetableSubstitution.updateMany.mockResolvedValue({ count: 2 });

    const service = new TimetableService(prisma);
    const result = await service.revokeLeave(UUID_1, UUID_2, UUID_3, { reviewNote: "Resumed" });

    expect(result.status).toBe("revoked");
    expect(tx.timetableSubstitution.updateMany).toHaveBeenCalledWith({
      where: { schoolId: UUID_1, leaveRequestId: UUID_3, status: "assigned" },
      data: { status: "cancelled" },
    });
    expect(tx.auditLog.create).toHaveBeenCalled();
  });

  it("rejects substitution if substitute teaches another slot in the same period or is on leave", async () => {
    const { prisma, tx } = makePrismaMock();
    tx.$queryRaw
      .mockResolvedValueOnce([{ id: UUID_4 }]) // lock staff
      .mockResolvedValueOnce([
        {
          id: UUID_3,
          teacher_staff_id: "88888888-8888-4888-8888-888888888888",
          period_id: "77777777-7777-4777-8777-777777777777",
          day_of_week: 1, // Monday (2026-06-01 is Monday)
          effective_from: new Date("2026-04-01T00:00:00.000Z"),
          effective_to: new Date("2027-03-31T00:00:00.000Z"),
        },
      ]);
    tx.staffProfile.findFirst.mockResolvedValue({ id: UUID_4, isActive: true });
    tx.teacherLeaveRequest.findFirst.mockResolvedValue(null);
    tx.timetableSlot.findFirst.mockResolvedValue({ id: "66666666-6666-4666-8666-666666666666" });

    const service = new TimetableService(prisma);
    await expect(
      service.createSubstitution(UUID_1, UUID_2, {
        slotId: UUID_3,
        substituteDate: "2026-06-01",
        substituteStaffId: UUID_4,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it("rejects substitution when substituteDate day of week does not match slot", async () => {
    const { prisma, tx } = makePrismaMock();
    tx.$queryRaw.mockResolvedValueOnce([{ id: UUID_4 }]).mockResolvedValueOnce([
      {
        id: UUID_3,
        teacher_staff_id: "88888888-8888-4888-8888-888888888888",
        period_id: "77777777-7777-4777-8777-777777777777",
        day_of_week: 2, // Tuesday, while 2026-06-01 is Monday
        effective_from: new Date("2026-04-01T00:00:00.000Z"),
        effective_to: new Date("2027-03-31T00:00:00.000Z"),
      },
    ]);

    const service = new TimetableService(prisma);
    await expect(
      service.createSubstitution(UUID_1, UUID_2, {
        slotId: UUID_3,
        substituteDate: "2026-06-01",
        substituteStaffId: UUID_4,
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
