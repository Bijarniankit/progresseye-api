import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const DateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
  .refine((val) => {
    const d = new Date(`${val}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === val;
  }, "Invalid calendar date");

// =========================================================
// Periods
// =========================================================

export const ListPeriodsQuerySchema = z.object({
  academicYearId: z.string().uuid().optional(),
});
export class ListPeriodsQueryDto extends createZodDto(ListPeriodsQuerySchema) {}

export const CreateTimetablePeriodSchema = z
  .object({
    academicYearId: z.string().uuid("Valid academic year UUID is required"),
    name: z.string().trim().min(1, "Period name is required").max(80),
    sortOrder: z.number().int().min(1).max(100),
    startMinute: z.number().int().min(0).max(1439),
    endMinute: z.number().int().min(1).max(1440),
    isBreak: z.boolean().optional().default(false),
  })
  .refine((d) => d.startMinute < d.endMinute, {
    message: "startMinute must be strictly before endMinute",
    path: ["endMinute"],
  });
export class CreateTimetablePeriodDto extends createZodDto(CreateTimetablePeriodSchema) {}

export const UpdateTimetablePeriodSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    sortOrder: z.number().int().min(1).max(100).optional(),
    startMinute: z.number().int().min(0).max(1439).optional(),
    endMinute: z.number().int().min(1).max(1440).optional(),
    isBreak: z.boolean().optional(),
  })
  .refine(
    (d) => d.startMinute === undefined || d.endMinute === undefined || d.startMinute < d.endMinute,
    {
      message: "startMinute must be strictly before endMinute",
      path: ["endMinute"],
    },
  );
export class UpdateTimetablePeriodDto extends createZodDto(UpdateTimetablePeriodSchema) {}

export const TimetablePeriodResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  name: z.string(),
  sortOrder: z.number().int(),
  startMinute: z.number().int(),
  endMinute: z.number().int(),
  isBreak: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class TimetablePeriodResponseDto extends createZodDto(TimetablePeriodResponseSchema) {}

// =========================================================
// Rooms
// =========================================================

export const ListRoomsQuerySchema = z.object({
  includeInactive: z
    .enum(["true", "false"])
    .optional()
    .transform((v) => v === "true"),
});
export class ListRoomsQueryDto extends createZodDto(ListRoomsQuerySchema) {}

export const CreateTimetableRoomSchema = z.object({
  name: z.string().trim().min(1, "Room name is required").max(80),
  building: z.string().trim().max(80).nullable().optional(),
  capacity: z.number().int().min(1).max(2000).nullable().optional(),
  isActive: z.boolean().optional().default(true),
});
export class CreateTimetableRoomDto extends createZodDto(CreateTimetableRoomSchema) {}

export const UpdateTimetableRoomSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  building: z.string().trim().max(80).nullable().optional(),
  capacity: z.number().int().min(1).max(2000).nullable().optional(),
  isActive: z.boolean().optional(),
});
export class UpdateTimetableRoomDto extends createZodDto(UpdateTimetableRoomSchema) {}

export const TimetableRoomResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  name: z.string(),
  building: z.string().nullable(),
  capacity: z.number().int().nullable(),
  isActive: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class TimetableRoomResponseDto extends createZodDto(TimetableRoomResponseSchema) {}

// =========================================================
// Slots
// =========================================================

export const ListTimetableSlotsQuerySchema = z.object({
  academicYearId: z.string().uuid().optional(),
  sectionId: z.string().uuid().optional(),
  teacherStaffId: z.string().uuid().optional(),
  roomId: z.string().uuid().optional(),
  asOfDate: DateOnlySchema.optional(),
});
export class ListTimetableSlotsQueryDto extends createZodDto(ListTimetableSlotsQuerySchema) {}

export const CreateTimetableSlotSchema = z
  .object({
    academicYearId: z.string().uuid("Valid academic year UUID is required"),
    sectionId: z.string().uuid("Valid section UUID is required"),
    subjectId: z.string().uuid("Valid subject UUID is required"),
    teacherStaffId: z.string().uuid("Valid teacher staff profile UUID is required"),
    roomId: z.string().uuid().nullable().optional(),
    periodId: z.string().uuid("Valid period UUID is required"),
    dayOfWeek: z.number().int().min(1).max(7),
    effectiveFrom: DateOnlySchema,
    effectiveTo: DateOnlySchema,
  })
  .refine((d) => d.effectiveFrom <= d.effectiveTo, {
    message: "effectiveFrom must be on or before effectiveTo",
    path: ["effectiveTo"],
  });
export class CreateTimetableSlotDto extends createZodDto(CreateTimetableSlotSchema) {}

export const UpdateTimetableSlotSchema = z
  .object({
    subjectId: z.string().uuid().optional(),
    teacherStaffId: z.string().uuid().optional(),
    roomId: z.string().uuid().nullable().optional(),
    periodId: z.string().uuid().optional(),
    dayOfWeek: z.number().int().min(1).max(7).optional(),
    effectiveFrom: DateOnlySchema.optional(),
    effectiveTo: DateOnlySchema.optional(),
  })
  .refine(
    (d) =>
      d.effectiveFrom === undefined ||
      d.effectiveTo === undefined ||
      d.effectiveFrom <= d.effectiveTo,
    {
      message: "effectiveFrom must be on or before effectiveTo",
      path: ["effectiveTo"],
    },
  );
export class UpdateTimetableSlotDto extends createZodDto(UpdateTimetableSlotSchema) {}

export const TimetableStaffSummarySchema = z.object({
  id: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  designation: z.string().optional(),
  isActive: z.boolean().optional(),
  isLinkedToUser: z.boolean().optional(),
});
export class TimetableStaffSummaryDto extends createZodDto(TimetableStaffSummarySchema) {}

export const TimetableSlotResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  academicYearId: z.string().uuid(),
  sectionId: z.string().uuid(),
  sectionName: z.string(),
  className: z.string(),
  subjectId: z.string().uuid(),
  subjectName: z.string(),
  subjectCode: z.string(),
  teacherStaffId: z.string().uuid(),
  teacher: TimetableStaffSummarySchema,
  roomId: z.string().uuid().nullable(),
  roomName: z.string().nullable(),
  periodId: z.string().uuid(),
  periodName: z.string(),
  startMinute: z.number().int(),
  endMinute: z.number().int(),
  dayOfWeek: z.number().int(),
  effectiveFrom: z.string(),
  effectiveTo: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class TimetableSlotResponseDto extends createZodDto(TimetableSlotResponseSchema) {}

// =========================================================
// Teacher Leave Requests
// =========================================================

export const LeaveStatusEnum = z.enum(["pending", "approved", "rejected", "cancelled", "revoked"]);

export const ListLeavesQuerySchema = z.object({
  status: LeaveStatusEnum.optional(),
  staffProfileId: z.string().uuid().optional(),
});
export class ListLeavesQueryDto extends createZodDto(ListLeavesQuerySchema) {}

export const CreateLeaveRequestSchema = z
  .object({
    staffProfileId: z.string().uuid().optional(),
    startDate: DateOnlySchema,
    endDate: DateOnlySchema,
    reason: z.string().trim().min(3, "Reason is required").max(500),
  })
  .refine((d) => d.startDate <= d.endDate, {
    message: "startDate must be on or before endDate",
    path: ["endDate"],
  });
export class CreateLeaveRequestDto extends createZodDto(CreateLeaveRequestSchema) {}

export const ReviewLeaveRequestSchema = z.object({
  reviewNote: z.string().trim().max(500).nullable().optional(),
});
export class ReviewLeaveRequestDto extends createZodDto(ReviewLeaveRequestSchema) {}

export const TeacherLeaveResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  staffProfileId: z.string().uuid(),
  staffName: z.string(),
  requestedByUserId: z.string().uuid(),
  startDate: z.string(),
  endDate: z.string(),
  reason: z.string(),
  status: LeaveStatusEnum,
  reviewedByUserId: z.string().uuid().nullable(),
  reviewedAt: z.string().nullable(),
  reviewNote: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class TeacherLeaveResponseDto extends createZodDto(TeacherLeaveResponseSchema) {}

// =========================================================
// Substitutions
// =========================================================

export const SubstitutionStatusEnum = z.enum(["assigned", "cancelled"]);

export const ListSubstitutionsQuerySchema = z.object({
  date: DateOnlySchema.optional(),
  fromDate: DateOnlySchema.optional(),
  toDate: DateOnlySchema.optional(),
  slotId: z.string().uuid().optional(),
  substituteStaffId: z.string().uuid().optional(),
  leaveRequestId: z.string().uuid().optional(),
  status: SubstitutionStatusEnum.optional(),
});
export class ListSubstitutionsQueryDto extends createZodDto(ListSubstitutionsQuerySchema) {}

export const CreateSubstitutionSchema = z.object({
  slotId: z.string().uuid("Valid slot UUID is required"),
  substituteDate: DateOnlySchema,
  substituteStaffId: z.string().uuid("Valid substitute staff profile UUID is required"),
  leaveRequestId: z.string().uuid().nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});
export class CreateSubstitutionDto extends createZodDto(CreateSubstitutionSchema) {}

export const TimetableSubstitutionResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  slotId: z.string().uuid(),
  periodId: z.string().uuid(),
  periodName: z.string(),
  sectionId: z.string().uuid(),
  sectionName: z.string(),
  subjectName: z.string(),
  substituteDate: z.string(),
  substituteStaffId: z.string().uuid().optional(),
  substituteStaffName: z.string(),
  leaveRequestId: z.string().uuid().nullable(),
  assignedByUserId: z.string().uuid().nullable(),
  status: SubstitutionStatusEnum,
  notes: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export class TimetableSubstitutionResponseDto extends createZodDto(
  TimetableSubstitutionResponseSchema,
) {}

export const TimetableDeleteResponseSchema = z.object({
  deleted: z.boolean(),
  id: z.string().uuid(),
});
export class TimetableDeleteResponseDto extends createZodDto(TimetableDeleteResponseSchema) {}
