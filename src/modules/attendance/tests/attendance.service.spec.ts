import * as crypto from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { AttendanceService, getTodayIstDateOnly } from "../application/attendance.service";
import {
  decryptDeviceSecret,
  encryptDeviceSecret,
  sanitizeCsvCell,
  verifyDeviceHmacSignature,
} from "../domain/device-crypto";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";

function makeConfigMock() {
  return {
    get: jest.fn((key: string) =>
      key === "DEVICE_KEY_ENC_KEY"
        ? "unit-test-device-enc-key-32-bytes-long"
        : "unit-test-grace-enc-key-32-bytes-long",
    ),
  } as any;
}

describe("AttendanceService & DeviceCrypto (Unit)", () => {
  it("encrypts/decrypts device secrets and verifies HMAC-SHA256 in constant time", () => {
    const master = "unit-test-device-enc-key-32-bytes-long";
    const secret = "super-secret-device-key";
    const enc = encryptDeviceSecret(secret, master);
    expect(enc).not.toContain(secret);
    expect(decryptDeviceSecret(enc, master)).toBe(secret);

    const ts = "1798120000";
    const body = JSON.stringify({ idempotencyKey: "k1", deviceUserId: "CARD-001" });
    const sig = crypto.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");

    expect(verifyDeviceHmacSignature(secret, ts, body, sig)).toBe(true);
    expect(verifyDeviceHmacSignature(secret, ts, body, "0".repeat(64))).toBe(false);
    expect(verifyDeviceHmacSignature(secret, ts, body, "not-hex")).toBe(false);
  });

  it("neutralizes CSV formula injection characters (=, +, -, @)", () => {
    expect(sanitizeCsvCell("=CMD()")).toBe("'=CMD()");
    expect(sanitizeCsvCell("+1+1")).toBe("'+1+1");
    expect(sanitizeCsvCell("-2+3")).toBe("'-2+3");
    expect(sanitizeCsvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(sanitizeCsvCell("Aarav")).toBe("Aarav");
  });

  it("throws 404 for non-UUID student/device IDs", async () => {
    const prisma = { withTenant: jest.fn() } as any;
    const service = new AttendanceService(prisma, makeConfigMock());

    await expect(
      service.getStudentHistory(UUID_1, UUID_2, ["attendance.record.read"], "bad-id", {}),
    ).rejects.toThrow(NotFoundException);
    await expect(service.rotateDeviceKey(UUID_1, UUID_2, "bad-id")).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.deleteDevice(UUID_1, UUID_2, "bad-id")).rejects.toThrow(NotFoundException);
  });

  it("rejects future attendance dates for everyone (including principal)", async () => {
    const prisma = { withTenant: jest.fn() } as any;
    const service = new AttendanceService(prisma, makeConfigMock());
    const future = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10);

    await expect(
      service.bulkMark(UUID_1, UUID_2, ["attendance.record.write", "attendance.override.manage"], {
        clientRequestId: UUID_4,
        academicYearId: UUID_2,
        sectionId: UUID_3,
        attendanceDate: future,
        overrideReason: "Future test",
        entries: [{ studentId: UUID_1, status: "present", expectedVersion: null }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("rejects periodId in daily mode and missing periodId in period mode", async () => {
    const today = getTodayIstDateOnly();
    const yearStart = new Date("2020-01-01T00:00:00.000Z");
    const yearEnd = new Date("2030-12-31T00:00:00.000Z");

    const txDaily = {
      school: { findFirst: jest.fn().mockResolvedValue({ id: UUID_1, attendanceMode: "daily" }) },
      academicYear: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: UUID_2, startDate: yearStart, endDate: yearEnd }),
      },
      section: {
        findFirst: jest.fn().mockResolvedValue({
          id: UUID_3,
          academicYearId: UUID_2,
          classTeacherUserId: UUID_2,
        }),
      },
      userRole: { findMany: jest.fn().mockResolvedValue([{ role: { slug: "principal" } }]) },
    };
    const prismaDaily = {
      withTenant: jest.fn(async (_s: string, fn: (t: any) => Promise<any>) => fn(txDaily)),
    } as any;
    const serviceDaily = new AttendanceService(prismaDaily, makeConfigMock());

    await expect(
      serviceDaily.bulkMark(UUID_1, UUID_2, ["attendance.record.write"], {
        clientRequestId: UUID_4,
        academicYearId: UUID_2,
        sectionId: UUID_3,
        attendanceDate: today,
        periodId: UUID_1,
        entries: [{ studentId: UUID_1, status: "present", expectedVersion: null }],
      }),
    ).rejects.toThrow(BadRequestException);

    txDaily.school.findFirst.mockResolvedValue({ id: UUID_1, attendanceMode: "period" });
    await expect(
      serviceDaily.bulkMark(UUID_1, UUID_2, ["attendance.record.write"], {
        clientRequestId: UUID_4,
        academicYearId: UUID_2,
        sectionId: UUID_3,
        attendanceDate: today,
        entries: [{ studentId: UUID_1, status: "present", expectedVersion: null }],
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it("blocks teacher from marking past attendance without override permission", async () => {
    const tx = {
      school: { findFirst: jest.fn().mockResolvedValue({ id: UUID_1, attendanceMode: "daily" }) },
      academicYear: {
        findFirst: jest.fn().mockResolvedValue({
          id: UUID_2,
          startDate: new Date("2020-01-01T00:00:00.000Z"),
          endDate: new Date("2030-12-31T00:00:00.000Z"),
        }),
      },
      section: {
        findFirst: jest.fn().mockResolvedValue({
          id: UUID_3,
          academicYearId: UUID_2,
          classTeacherUserId: UUID_2,
        }),
      },
      userRole: { findMany: jest.fn().mockResolvedValue([{ role: { slug: "teacher" } }]) },
    };
    const prisma = {
      withTenant: jest.fn(async (_s: string, fn: (t: any) => Promise<any>) => fn(tx)),
    } as any;
    const service = new AttendanceService(prisma, makeConfigMock());

    await expect(
      service.bulkMark(UUID_1, UUID_2, ["attendance.record.write"], {
        clientRequestId: UUID_4,
        academicYearId: UUID_2,
        sectionId: UUID_3,
        attendanceDate: "2026-04-10",
        entries: [{ studentId: UUID_1, status: "present", expectedVersion: null }],
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it("rejects device punch outside 5-minute replay window with 401", async () => {
    const prisma = { withTenant: jest.fn() } as any;
    const service = new AttendanceService(prisma, makeConfigMock());
    const staleTs = String(Math.floor(Date.now() / 1000) - 600);

    await expect(
      service.recordDevicePunch(UUID_1, UUID_2, staleTs, "a".repeat(64), "{}", {
        idempotencyKey: "k-stale",
        deviceUserId: "CARD-001",
        punchedAt: new Date().toISOString(),
        status: "present",
      }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
