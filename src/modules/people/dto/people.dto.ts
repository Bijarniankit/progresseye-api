import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(val: string): boolean {
  if (!ISO_DATE_REGEX.test(val)) return false;
  const parsed = new Date(`${val}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === val;
}

const IsoDateStringSchema = z
  .string()
  .refine(isValidIsoDate, "Date must be a valid YYYY-MM-DD date");

export const STUDENT_STATUS_VALUES = [
  "applied",
  "active",
  "transferred",
  "graduated",
  "withdrawn",
] as const;
export type StudentStatus = (typeof STUDENT_STATUS_VALUES)[number];

export const ENROLLMENT_STATUS_VALUES = [
  "active",
  "promoted",
  "transferred",
  "graduated",
  "withdrawn",
  "reassigned",
] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUS_VALUES)[number];

export const STUDENT_GENDER_VALUES = ["male", "female", "other"] as const;
export const PHOTO_CONTENT_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

// ─── Staff DTOs ───────────────────────────────────────────────────────────────

export const ListStaffQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  department: z.string().trim().max(80).optional(),
});
export class ListStaffQueryDto extends createZodDto(ListStaffQuerySchema) {}

export const StaffQualificationSchema = z.object({
  degree: z.string().trim().min(1).max(120),
  institution: z.string().trim().min(1).max(160).optional(),
  year: z.coerce.number().int().min(1950).max(2100).optional(),
});

export const CreateStaffSchema = z.object({
  userId: z.string().uuid().nullable().optional(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  employeeCode: z.string().trim().min(1).max(40).nullable().optional(),
  designation: z.string().trim().min(1).max(100),
  department: z.string().trim().min(1).max(80).nullable().optional(),
  employmentType: z.enum(["full_time", "part_time", "contract", "visiting"]).nullable().optional(),
  joiningDate: IsoDateStringSchema.nullable().optional(),
  qualifications: z.array(StaffQualificationSchema).max(20).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  isActive: z.boolean().optional(),
});
export class CreateStaffDto extends createZodDto(CreateStaffSchema) {}

export const UpdateStaffSchema = CreateStaffSchema.partial();
export class UpdateStaffDto extends createZodDto(UpdateStaffSchema) {}

export class StaffResponseDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  userId!: string | null;

  @ApiProperty()
  firstName!: string;

  @ApiProperty()
  lastName!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  employeeCode!: string | null;

  @ApiProperty()
  designation!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  department!: string | null;

  @ApiProperty()
  isActive!: boolean;

  @ApiPropertyOptional({ type: String, nullable: true })
  employmentType!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  joiningDate!: string | null;

  @ApiPropertyOptional({ type: "array", nullable: true, items: { type: "object" } })
  qualifications!: Array<{ degree: string; institution?: string; year?: number }> | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  notes!: string | null;

  @ApiProperty()
  createdAt!: string;

  @ApiProperty()
  updatedAt!: string;
}

export class StaffListResponseDto {
  @ApiProperty({ type: [StaffResponseDto] })
  items!: StaffResponseDto[];

  @ApiProperty()
  total!: number;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  limit!: number;
}

// ─── Guardian DTOs ────────────────────────────────────────────────────────────

export const ListGuardiansQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
});
export class ListGuardiansQueryDto extends createZodDto(ListGuardiansQuerySchema) {}

export const CreateGuardianSchema = z.object({
  userId: z.string().uuid().nullable().optional(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  phone: z.string().trim().min(5).max(30),
  email: z.string().trim().email().max(160).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
});
export class CreateGuardianDto extends createZodDto(CreateGuardianSchema) {}

export const UpdateGuardianSchema = CreateGuardianSchema.partial();
export class UpdateGuardianDto extends createZodDto(UpdateGuardianSchema) {}

export const LinkGuardianSchema = z.object({
  guardianId: z.string().uuid(),
  relationship: z.string().trim().min(1).max(60),
  isPrimary: z.boolean().optional(),
  hasPortalAccess: z.boolean().optional(),
});
export class LinkGuardianDto extends createZodDto(LinkGuardianSchema) {}

export class GuardianResponseDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  userId!: string | null;

  @ApiProperty()
  firstName!: string;

  @ApiProperty()
  lastName!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  phone!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  email!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  address!: string | null;

  @ApiProperty()
  createdAt!: string;

  @ApiProperty()
  updatedAt!: string;
}

export class GuardianListResponseDto {
  @ApiProperty({ type: [GuardianResponseDto] })
  items!: GuardianResponseDto[];

  @ApiProperty()
  total!: number;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  limit!: number;
}

export class StudentGuardianLinkResponseDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ format: "uuid" })
  guardianId!: string;

  @ApiProperty()
  firstName!: string;

  @ApiProperty()
  lastName!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  phone!: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  email!: string | null;

  @ApiProperty()
  relationship!: string;

  @ApiProperty()
  isPrimary!: boolean;

  @ApiProperty()
  hasPortalAccess!: boolean;
}

// ─── Student & Enrollment DTOs ────────────────────────────────────────────────

export const ListStudentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  academicYearId: z.string().uuid().optional(),
  sectionId: z.string().uuid().optional(),
  status: z.enum(STUDENT_STATUS_VALUES).optional(),
});
export class ListStudentsQueryDto extends createZodDto(ListStudentsQuerySchema) {}

export const InitialGuardianInputSchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  phone: z.string().trim().min(5).max(30),
  relationship: z.string().trim().min(1).max(60),
  email: z.string().trim().email().max(160).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  isPrimary: z.boolean().optional(),
});

export const CreateStudentSchema = z.object({
  userId: z.string().uuid().nullable().optional(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  dateOfBirth: IsoDateStringSchema,
  gender: z.enum(STUDENT_GENDER_VALUES),
  status: z.enum(["applied", "active"]).optional(),
  academicYearId: z.string().uuid(),
  sectionId: z.string().uuid(),
  rollNumber: z.coerce.number().int().min(1).max(9999).nullable().optional(),
  guardian: InitialGuardianInputSchema,
});
export class CreateStudentDto extends createZodDto(CreateStudentSchema) {}

export const UpdateStudentSchema = z.object({
  userId: z.string().uuid().nullable().optional(),
  firstName: z.string().trim().min(1).max(80).optional(),
  lastName: z.string().trim().min(1).max(80).optional(),
  dateOfBirth: IsoDateStringSchema.optional(),
  gender: z.enum(STUDENT_GENDER_VALUES).optional(),
});
export class UpdateStudentDto extends createZodDto(UpdateStudentSchema) {}

export const StudentStatusTransitionSchema = z.object({
  status: z.enum(STUDENT_STATUS_VALUES),
});
export class StudentStatusTransitionDto extends createZodDto(StudentStatusTransitionSchema) {}

export const CreateEnrollmentSchema = z.object({
  academicYearId: z.string().uuid(),
  sectionId: z.string().uuid(),
  rollNumber: z.coerce.number().int().min(1).max(9999).nullable().optional(),
});
export class CreateEnrollmentDto extends createZodDto(CreateEnrollmentSchema) {}

export const TransferSectionSchema = z.object({
  academicYearId: z.string().uuid(),
  toSectionId: z.string().uuid(),
  rollNumber: z.coerce.number().int().min(1).max(9999).nullable().optional(),
});
export class TransferSectionDto extends createZodDto(TransferSectionSchema) {}

export class EnrollmentResponseDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ format: "uuid" })
  studentId!: string;

  @ApiProperty({ format: "uuid" })
  academicYearId!: string;

  @ApiProperty()
  academicYearName!: string;

  @ApiProperty({ format: "uuid" })
  sectionId!: string;

  @ApiProperty()
  sectionDisplayName!: string;

  @ApiPropertyOptional({ type: Number, nullable: true })
  rollNumber!: number | null;

  @ApiProperty({ enum: ENROLLMENT_STATUS_VALUES })
  status!: EnrollmentStatus;

  @ApiProperty()
  enrolledAt!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  endedAt!: string | null;
}

export class StudentResponseDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  userId!: string | null;

  @ApiProperty()
  admissionNumber!: string;

  @ApiProperty()
  firstName!: string;

  @ApiProperty()
  lastName!: string;

  @ApiProperty()
  dateOfBirth!: string;

  @ApiProperty({ enum: STUDENT_GENDER_VALUES })
  gender!: string;

  @ApiProperty({ enum: STUDENT_STATUS_VALUES })
  status!: StudentStatus;

  @ApiProperty({ enum: ["none", "pending", "ready", "failed"] })
  photoStatus!: string;

  @ApiPropertyOptional({ type: EnrollmentResponseDto, nullable: true })
  currentEnrollment!: EnrollmentResponseDto | null;

  @ApiProperty()
  createdAt!: string;

  @ApiProperty()
  updatedAt!: string;
}

export class StudentDetailResponseDto extends StudentResponseDto {
  @ApiProperty({ type: [StudentGuardianLinkResponseDto] })
  guardians!: StudentGuardianLinkResponseDto[];

  @ApiProperty({ type: [EnrollmentResponseDto] })
  enrollments!: EnrollmentResponseDto[];
}

export class StudentListResponseDto {
  @ApiProperty({ type: [StudentResponseDto] })
  items!: StudentResponseDto[];

  @ApiProperty()
  total!: number;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  limit!: number;
}

// ─── Parent Connection Request DTOs ───────────────────────────────────────────

export const SubmitParentConnectionRequestSchema = z.object({
  admissionNumber: z.string().trim().min(1).max(40),
  dateOfBirth: IsoDateStringSchema,
  relationship: z.string().trim().min(1).max(60),
});
export class SubmitParentConnectionRequestDto extends createZodDto(
  SubmitParentConnectionRequestSchema,
) {}

export class ParentConnectionSubmitResponseDto {
  @ApiProperty()
  message!: string;
}

export class ParentConnectionRequestItemDto {
  @ApiProperty({ format: "uuid" })
  id!: string;

  @ApiProperty({ format: "uuid" })
  parentUserId!: string;

  @ApiProperty()
  submittedAdmissionNumber!: string;

  @ApiProperty()
  submittedDateOfBirth!: string;

  @ApiProperty()
  relationship!: string;

  @ApiPropertyOptional({ type: String, nullable: true, format: "uuid" })
  matchedStudentId!: string | null;

  @ApiProperty({ enum: ["pending", "approved", "rejected"] })
  status!: string;

  @ApiProperty()
  createdAt!: string;
}

export const ReviewParentConnectionRequestSchema = z.object({
  decision: z.enum(["approve", "reject"]),
});
export class ReviewParentConnectionRequestDto extends createZodDto(
  ReviewParentConnectionRequestSchema,
) {}

// ─── Student Photo DTOs ───────────────────────────────────────────────────────

export const CreatePhotoUploadUrlSchema = z.object({
  contentType: z.enum(PHOTO_CONTENT_TYPES),
});
export class CreatePhotoUploadUrlDto extends createZodDto(CreatePhotoUploadUrlSchema) {}

export class PhotoUploadPostResponseDto {
  @ApiProperty({ format: "uuid" })
  intentId!: string;

  @ApiProperty()
  url!: string;

  @ApiProperty({ type: "object", additionalProperties: { type: "string" } })
  fields!: Record<string, string>;

  @ApiProperty()
  maxSizeBytes!: number;

  @ApiProperty()
  expiresInSeconds!: number;
}

export const ConfirmPhotoUploadSchema = z.object({
  intentId: z.string().uuid(),
});
export class ConfirmPhotoUploadDto extends createZodDto(ConfirmPhotoUploadSchema) {}

export class PhotoConfirmResponseDto {
  @ApiProperty({ enum: ["pending", "ready", "failed"] })
  photoStatus!: string;
}

export class PhotoReadUrlResponseDto {
  @ApiProperty()
  signedUrl!: string;

  @ApiProperty()
  expiresInSeconds!: number;
}

export class PeopleDeleteResponseDto {
  @ApiProperty()
  deleted!: boolean;
}
