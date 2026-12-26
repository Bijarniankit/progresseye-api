import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const DateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
  .refine((val) => {
    const d = new Date(`${val}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
  }, "Invalid calendar date");

const MonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Month must be in YYYY-MM format");

export const AttendanceModeEnum = z.enum(["daily", "period"]);
export const AttendanceStatusEnum = z.enum(["present", "absent", "late", "leave"]);
export const AttendanceSourceEnum = z.enum(["manual", "device"]);

// =========================================================
// Settings
// =========================================================

export const AttendanceSettingsResponseSchema = z.object({
  schoolId: z.string().uuid(),
  attendanceMode: AttendanceModeEnum,
});
export class AttendanceSettingsResponseDto extends createZodDto(AttendanceSettingsResponseSchema) {}

export const UpdateAttendanceSettingsSchema = z.object({
  attendanceMode: AttendanceModeEnum,
});
export class UpdateAttendanceSettingsDto extends createZodDto(UpdateAttendanceSettingsSchema) {}

// =========================================================
// Marking & Records
// =========================================================

export const AttendanceEntryInputSchema = z.object({
  studentId: z.string().uuid("Valid student UUID is required"),
  status: AttendanceStatusEnum,
  expectedVersion: z.number().int().min(1).nullable(),
  remarks: z.string().trim().max(250).nullable().optional(),
});

export const BulkMarkAttendanceSchema = z.object({
  clientRequestId: z.string().uuid("Valid clientRequestId UUID is required"),
  academicYearId: z.string().uuid("Valid academic year UUID is required"),
  sectionId: z.string().uuid("Valid section UUID is required"),
  attendanceDate: DateOnlySchema,
  periodId: z.string().uuid().nullable().optional(),
  overrideReason: z.string().trim().max(300).nullable().optional(),
  entries: z.array(AttendanceEntryInputSchema).min(1).max(200),
});
export class BulkMarkAttendanceDto extends createZodDto(BulkMarkAttendanceSchema) {}

export const AttendanceRecordResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  sectionId: z.string().uuid(),
  studentId: z.string().uuid(),
  admissionNumber: z.string(),
  studentName: z.string(),
  periodId: z.string().uuid().nullable(),
  attendanceDate: z.string(),
  status: AttendanceStatusEnum,
  source: AttendanceSourceEnum,
  markedByUserId: z.string().uuid().nullable(),
  overrideReason: z.string().nullable(),
  remarks: z.string().nullable(),
  version: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class AttendanceRecordResponseDto extends createZodDto(AttendanceRecordResponseSchema) {}

export const BulkMarkAttendanceResponseSchema = z.object({
  deduplicated: z.boolean(),
  markedCount: z.number().int(),
  absentOutboxCount: z.number().int(),
  records: z.array(AttendanceRecordResponseSchema),
});
export class BulkMarkAttendanceResponseDto extends createZodDto(BulkMarkAttendanceResponseSchema) {}

export const ListAttendanceRecordsQuerySchema = z.object({
  academicYearId: z.string().uuid().optional(),
  sectionId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
  attendanceDate: DateOnlySchema.optional(),
  fromDate: DateOnlySchema.optional(),
  toDate: DateOnlySchema.optional(),
  periodId: z.string().uuid().optional(),
});
export class ListAttendanceRecordsQueryDto extends createZodDto(ListAttendanceRecordsQuerySchema) {}

// =========================================================
// Reports & Export
// =========================================================

export const MonthlyAttendanceReportQuerySchema = z.object({
  academicYearId: z.string().uuid("Valid academic year UUID is required"),
  month: MonthSchema,
  sectionId: z.string().uuid().optional(),
});
export class MonthlyAttendanceReportQueryDto extends createZodDto(
  MonthlyAttendanceReportQuerySchema,
) {}

export const MonthlyAttendanceStudentSummarySchema = z.object({
  studentId: z.string().uuid(),
  admissionNumber: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  sectionId: z.string().uuid(),
  presentCount: z.number().int(),
  absentCount: z.number().int(),
  lateCount: z.number().int(),
  leaveCount: z.number().int(),
  totalMarked: z.number().int(),
  attendancePercent: z.number(),
});
export class MonthlyAttendanceStudentSummaryDto extends createZodDto(
  MonthlyAttendanceStudentSummarySchema,
) {}

export const StudentAttendanceHistoryQuerySchema = z.object({
  academicYearId: z.string().uuid().optional(),
  month: MonthSchema.optional(),
  fromDate: DateOnlySchema.optional(),
  toDate: DateOnlySchema.optional(),
});
export class StudentAttendanceHistoryQueryDto extends createZodDto(
  StudentAttendanceHistoryQuerySchema,
) {}

export const StudentAttendanceDayEntrySchema = z.object({
  attendanceDate: z.string(),
  status: AttendanceStatusEnum,
  source: AttendanceSourceEnum,
  periodId: z.string().uuid().nullable(),
});

export const StudentAttendanceHistoryResponseSchema = z.object({
  studentId: z.string().uuid(),
  admissionNumber: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  attendanceMode: AttendanceModeEnum,
  entries: z.array(StudentAttendanceDayEntrySchema),
});
export class StudentAttendanceHistoryResponseDto extends createZodDto(
  StudentAttendanceHistoryResponseSchema,
) {}

export const ExportAttendanceQuerySchema = z.object({
  academicYearId: z.string().uuid("Valid academic year UUID is required"),
  month: MonthSchema,
  sectionId: z.string().uuid().optional(),
  format: z.enum(["csv", "xlsx"]).default("csv"),
});
export class ExportAttendanceQueryDto extends createZodDto(ExportAttendanceQuerySchema) {}

// =========================================================
// Devices & Punches
// =========================================================

export const CreateAttendanceDeviceSchema = z.object({
  name: z.string().trim().min(1, "Device name is required").max(80),
  location: z.string().trim().max(120).nullable().optional(),
});
export class CreateAttendanceDeviceDto extends createZodDto(CreateAttendanceDeviceSchema) {}

export const AttendanceDeviceResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  name: z.string(),
  location: z.string().nullable(),
  hasSecondaryKey: z.boolean(),
  isActive: z.boolean(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class AttendanceDeviceResponseDto extends createZodDto(AttendanceDeviceResponseSchema) {}

export const CreateAttendanceDeviceResponseSchema = z.object({
  device: AttendanceDeviceResponseSchema,
  primarySecret: z.string(),
});
export class CreateAttendanceDeviceResponseDto extends createZodDto(
  CreateAttendanceDeviceResponseSchema,
) {}

export const DevicePunchSchema = z.object({
  idempotencyKey: z.string().trim().min(4).max(120),
  deviceUserId: z.string().trim().min(1).max(80),
  punchedAt: z.string().datetime({ offset: true }),
  status: z.literal("present").default("present"),
});
export class DevicePunchDto extends createZodDto(DevicePunchSchema) {}

export const DevicePunchResponseSchema = z.object({
  deduplicated: z.boolean(),
  recorded: z.boolean(),
  unknownDeviceUserId: z.boolean(),
  punchId: z.string().uuid().nullable(),
  studentId: z.string().uuid().nullable(),
  attendanceDate: z.string().nullable(),
  status: z.literal("present").nullable(),
});
export class DevicePunchResponseDto extends createZodDto(DevicePunchResponseSchema) {}

export const SetStudentDeviceCardSchema = z.object({
  deviceCardId: z.string().trim().min(1).max(80).nullable(),
});
export class SetStudentDeviceCardDto extends createZodDto(SetStudentDeviceCardSchema) {}

export const StudentDeviceCardResponseSchema = z.object({
  studentId: z.string().uuid(),
  deviceCardId: z.string().nullable(),
});
export class StudentDeviceCardResponseDto extends createZodDto(StudentDeviceCardResponseSchema) {}
