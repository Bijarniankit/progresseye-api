import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const GradeBandInputSchema = z.object({
  label: z.string().trim().min(1).max(20),
  minPercentage: z.number().min(0).max(100),
  gradePoint: z.number().min(0).max(100),
  remark: z.string().trim().max(100).nullable().optional(),
});

export const CreateGradingSchemeSchema = z.object({
  name: z.string().trim().min(1).max(120),
  templateSource: z.enum(["cbse_style", "icse_style", "custom"]).default("custom"),
  passPercentage: z.number().min(0).max(100),
  bands: z.array(GradeBandInputSchema).min(1).max(30),
});
export class CreateGradingSchemeDto extends createZodDto(CreateGradingSchemeSchema) {}

export const UpdateGradingSchemeSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  passPercentage: z.number().min(0).max(100).optional(),
  bands: z.array(GradeBandInputSchema).min(1).max(30).optional(),
});
export class UpdateGradingSchemeDto extends createZodDto(UpdateGradingSchemeSchema) {}

export const CreateExamSchema = z.object({
  academicYearId: z.string().uuid(),
  termId: z.string().uuid(),
  gradingSchemeId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  examType: z.enum(["unit_test", "mid_term", "final"]),
  weightage: z.number().positive().max(100).default(100),
});
export class CreateExamDto extends createZodDto(CreateExamSchema) {}

export const UpsertExamSubjectSchema = z.object({
  sectionId: z.string().uuid(),
  subjectId: z.string().uuid(),
  examDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(1).max(1440),
  maxMarks: z.number().positive().max(10000),
  passMarks: z.number().min(0).max(10000).nullable().optional(),
});
export class UpsertExamSubjectDto extends createZodDto(UpsertExamSubjectSchema) {}

export const SaveMarkEntrySchema = z.object({
  studentId: z.string().uuid(),
  status: z.enum(["present", "absent", "exempt"]),
  marksObtained: z.number().min(0).max(10000).nullable().optional(),
  expectedVersion: z.number().int().min(1).nullable(),
});

export const SaveSubjectMarksSchema = z.object({
  entries: z.array(SaveMarkEntrySchema).min(1).max(200),
});
export class SaveSubjectMarksDto extends createZodDto(SaveSubjectMarksSchema) {}

export const LockSubjectMarksSchema = z.object({
  studentIds: z.array(z.string().uuid()).min(1).max(200).optional(),
});
export class LockSubjectMarksDto extends createZodDto(LockSubjectMarksSchema) {}

export const UnlockSubjectMarksSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  studentIds: z.array(z.string().uuid()).min(1).max(200).optional(),
});
export class UnlockSubjectMarksDto extends createZodDto(UnlockSubjectMarksSchema) {}

export const CreateModerationSchema = z.object({
  examMarkId: z.string().uuid(),
  proposedStatus: z.enum(["present", "absent", "exempt"]),
  proposedMarks: z.number().min(0).max(10000).nullable().optional(),
  reason: z.string().trim().min(3).max(500),
});
export class CreateModerationDto extends createZodDto(CreateModerationSchema) {}

export const ReviewModerationSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reviewNote: z.string().trim().max(500).optional(),
});
export class ReviewModerationDto extends createZodDto(ReviewModerationSchema) {}

export const RaiseDisputeSchema = z.object({
  examMarkId: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
});
export class RaiseDisputeDto extends createZodDto(RaiseDisputeSchema) {}

export const ResolveDisputeSchema = z.object({
  action: z.enum(["propose_moderation", "reject"]),
  resolutionNote: z.string().trim().min(3).max(500),
  proposedStatus: z.enum(["present", "absent", "exempt"]).optional(),
  proposedMarks: z.number().min(0).max(10000).nullable().optional(),
});
export class ResolveDisputeDto extends createZodDto(ResolveDisputeSchema) {}

export const UnpublishClassSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});
export class UnpublishClassDto extends createZodDto(UnpublishClassSchema) {}

export const ListExamsQuerySchema = z.object({
  academicYearId: z.string().uuid().optional(),
  termId: z.string().uuid().optional(),
});
export class ListExamsQueryDto extends createZodDto(ListExamsQuerySchema) {}

export const ExamResultsQuerySchema = z.object({
  classId: z.string().uuid(),
});
export class ExamResultsQueryDto extends createZodDto(ExamResultsQuerySchema) {}

export const TermWeightedResultsQuerySchema = z.object({
  classId: z.string().uuid(),
});
export class TermWeightedResultsQueryDto extends createZodDto(TermWeightedResultsQuerySchema) {}

export const ExcludeExamSubjectSchema = z.object({
  sectionId: z.string().uuid(),
  subjectId: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
});
export class ExcludeExamSubjectDto extends createZodDto(ExcludeExamSubjectSchema) {}

export const SetTermGradingSchemeSchema = z.object({
  gradingSchemeId: z.string().uuid(),
});
export class SetTermGradingSchemeDto extends createZodDto(SetTermGradingSchemeSchema) {}

export const CreateLogoUploadIntentSchema = z.object({
  contentType: z.enum(["image/png", "image/jpeg"]),
});
export class CreateLogoUploadIntentDto extends createZodDto(CreateLogoUploadIntentSchema) {}

export const ConfirmLogoUploadSchema = z.object({
  objectKey: z.string().trim().min(1).max(500),
});
export class ConfirmLogoUploadDto extends createZodDto(ConfirmLogoUploadSchema) {}

export const HallTicketsQuerySchema = z.object({
  sectionId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
});
export class HallTicketsQueryDto extends createZodDto(HallTicketsQuerySchema) {}
