import { createZodDto } from "nestjs-zod";
import { z } from "zod";

const dateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be formatted as YYYY-MM-DD");

export const CreateAcademicYearSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    startDate: dateOnlySchema,
    endDate: dateOnlySchema,
    isCurrent: z.boolean().optional().default(false),
  })
  .refine((data) => data.startDate < data.endDate, {
    message: "startDate must be strictly before endDate",
    path: ["endDate"],
  });
export class CreateAcademicYearDto extends createZodDto(CreateAcademicYearSchema) {}

export const UpdateAcademicYearSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    startDate: dateOnlySchema.optional(),
    endDate: dateOnlySchema.optional(),
  })
  .refine((data) => !(data.startDate && data.endDate) || data.startDate < data.endDate, {
    message: "startDate must be strictly before endDate",
    path: ["endDate"],
  });
export class UpdateAcademicYearDto extends createZodDto(UpdateAcademicYearSchema) {}

export const CreateTermSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    startDate: dateOnlySchema,
    endDate: dateOnlySchema,
    sortOrder: z.coerce.number().int().min(0).max(100).default(0),
  })
  .refine((data) => data.startDate < data.endDate, {
    message: "startDate must be strictly before endDate",
    path: ["endDate"],
  });
export class CreateTermDto extends createZodDto(CreateTermSchema) {}

export const UpdateTermSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    startDate: dateOnlySchema.optional(),
    endDate: dateOnlySchema.optional(),
    sortOrder: z.coerce.number().int().min(0).max(100).optional(),
  })
  .refine((data) => !(data.startDate && data.endDate) || data.startDate < data.endDate, {
    message: "startDate must be strictly before endDate",
    path: ["endDate"],
  });
export class UpdateTermDto extends createZodDto(UpdateTermSchema) {}

export const CreateSchoolClassSchema = z.object({
  name: z.string().trim().min(1).max(100),
  code: z.string().trim().min(1).max(30).nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(500).default(0),
});
export class CreateSchoolClassDto extends createZodDto(CreateSchoolClassSchema) {}

export const UpdateSchoolClassSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  code: z.string().trim().min(1).max(30).nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(500).optional(),
});
export class UpdateSchoolClassDto extends createZodDto(UpdateSchoolClassSchema) {}

export const CreateSectionSchema = z.object({
  academicYearId: z.string().uuid(),
  classId: z.string().uuid(),
  name: z.string().trim().min(1).max(50),
  capacity: z.coerce.number().int().min(1).max(500).nullable().optional(),
  classTeacherUserId: z.string().uuid().nullable().optional(),
});
export class CreateSectionDto extends createZodDto(CreateSectionSchema) {}

export const UpdateSectionSchema = z.object({
  name: z.string().trim().min(1).max(50).optional(),
  capacity: z.coerce.number().int().min(1).max(500).nullable().optional(),
});
export class UpdateSectionDto extends createZodDto(UpdateSectionSchema) {}

export const AssignTeacherSchema = z.object({
  teacherUserId: z.string().uuid().nullable(),
});
export class AssignTeacherDto extends createZodDto(AssignTeacherSchema) {}

export const CreateSubjectSchema = z.object({
  name: z.string().trim().min(1).max(100),
  code: z.string().trim().min(1).max(30),
  isElective: z.boolean().default(false),
});
export class CreateSubjectDto extends createZodDto(CreateSubjectSchema) {}

export const UpdateSubjectSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  code: z.string().trim().min(1).max(30).optional(),
  isElective: z.boolean().optional(),
});
export class UpdateSubjectDto extends createZodDto(UpdateSubjectSchema) {}

export const CreateSectionSubjectSchema = z.object({
  subjectId: z.string().uuid(),
  teacherUserId: z.string().uuid().nullable().optional(),
});
export class CreateSectionSubjectDto extends createZodDto(CreateSectionSubjectSchema) {}

export const ListAcademicQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export class ListAcademicQueryDto extends createZodDto(ListAcademicQuerySchema) {}

export const ListSectionsQuerySchema = z.object({
  academicYearId: z.string().uuid().optional(),
  classId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export class ListSectionsQueryDto extends createZodDto(ListSectionsQuerySchema) {}

// --- Response DTOs ---

export const TeacherSummarySchema = z.object({
  id: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  isAvailable: z.boolean(),
  unavailableReason: z.enum(["inactive", "deleted", "role_removed"]).nullable(),
});
export class TeacherSummaryDto extends createZodDto(TeacherSummarySchema) {}

export const TeacherOptionSchema = z.object({
  id: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
});
export class TeacherOptionDto extends createZodDto(TeacherOptionSchema) {}

export const AcademicYearResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  isCurrent: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class AcademicYearResponseDto extends createZodDto(AcademicYearResponseSchema) {}

export const TermResponseSchema = z.object({
  id: z.string().uuid(),
  academicYearId: z.string().uuid(),
  name: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  sortOrder: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class TermResponseDto extends createZodDto(TermResponseSchema) {}

export const SchoolClassResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  code: z.string().nullable(),
  sortOrder: z.number().int(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class SchoolClassResponseDto extends createZodDto(SchoolClassResponseSchema) {}

export const SectionResponseSchema = z.object({
  id: z.string().uuid(),
  academicYearId: z.string().uuid(),
  academicYearName: z.string(),
  classId: z.string().uuid(),
  className: z.string(),
  name: z.string(),
  displayName: z.string(),
  capacity: z.number().int().nullable(),
  classTeacher: TeacherSummarySchema.nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class SectionResponseDto extends createZodDto(SectionResponseSchema) {}

export const SubjectResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  code: z.string(),
  isElective: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class SubjectResponseDto extends createZodDto(SubjectResponseSchema) {}

export const SectionSubjectResponseSchema = z.object({
  id: z.string().uuid(),
  sectionId: z.string().uuid(),
  subjectId: z.string().uuid(),
  subjectName: z.string(),
  subjectCode: z.string(),
  isElective: z.boolean(),
  teacher: TeacherSummarySchema.nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export class SectionSubjectResponseDto extends createZodDto(SectionSubjectResponseSchema) {}

export const AcademicDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  id: z.string().uuid(),
});
export class AcademicDeleteResponseDto extends createZodDto(AcademicDeleteResponseSchema) {}
