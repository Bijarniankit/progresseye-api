import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import {
  CBSE_STYLE_TEMPLATE,
  computeTermWeightedResults,
  evaluateStudentExamResult,
  type GradingSchemeConfig,
  ICSE_STYLE_TEMPLATE,
  type MarkStatus,
  validateLowerBoundBands,
  validateTermExamWeights,
} from "../domain/grading.domain";
import type {
  CreateExamDto,
  CreateGradingSchemeDto,
  CreateModerationDto,
  LockSubjectMarksDto,
  RaiseDisputeDto,
  ResolveDisputeDto,
  ReviewModerationDto,
  SaveSubjectMarksDto,
  UnlockSubjectMarksDto,
  UnpublishClassDto,
  UpdateGradingSchemeDto,
  UpsertExamSubjectDto,
} from "../dto/assessment.dto";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(id: string, label = "Resource"): void {
  if (!UUID_REGEX.test(id)) {
    throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: `${label} not found` });
  }
}

export interface AssessmentActor {
  userId: string;
  roles: string[];
  permissions: string[];
}

function isStaffAdmin(roles: string[]): boolean {
  return roles.includes("principal") || roles.includes("exam_coordinator");
}

function isFamilyOnly(roles: string[]): boolean {
  return (
    !isStaffAdmin(roles) &&
    !roles.includes("teacher") &&
    (roles.includes("parent") || roles.includes("student"))
  );
}

@Injectable()
export class AssessmentService {
  constructor(private readonly prisma: PrismaService) {}

  private async resolveActor(
    tx: Prisma.TransactionClient,
    schoolId: string,
    userId: string,
    permissions: string[],
  ): Promise<AssessmentActor> {
    const userRoles = await tx.userRole.findMany({
      where: { schoolId, userId },
      select: { role: { select: { slug: true } } },
    });
    return {
      userId,
      roles: userRoles.map((ur) => ur.role.slug),
      permissions,
    };
  }

  private toSchemeConfig(scheme: {
    id: string;
    name: string;
    templateSource: string;
    isStartingTemplate: boolean;
    passPercentage: Prisma.Decimal | number;
    bands: Array<{
      label: string;
      minPercentage: Prisma.Decimal | number;
      gradePoint: Prisma.Decimal | number;
      remark: string | null;
    }>;
  }): GradingSchemeConfig {
    return {
      id: scheme.id,
      name: scheme.name,
      templateSource: scheme.templateSource as "cbse_style" | "icse_style" | "custom",
      isStartingTemplate: scheme.isStartingTemplate,
      passPercentage: Number(scheme.passPercentage),
      bands: scheme.bands.map((b) => ({
        label: b.label,
        minPercentage: Number(b.minPercentage),
        gradePoint: Number(b.gradePoint),
        remark: b.remark,
      })),
    };
  }

  private async assertTeacherAssignedToSubject(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actor: AssessmentActor,
    sectionId: string,
    subjectId: string,
  ): Promise<void> {
    if (isStaffAdmin(actor.roles)) {
      return;
    }
    if (!actor.roles.includes("teacher")) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message:
          "Only assigned teachers, exam coordinators, or principals may access subject marks.",
      });
    }
    const section = await tx.section.findFirst({
      where: { id: sectionId, schoolId, deletedAt: null },
      select: { classTeacherUserId: true },
    });
    if (section?.classTeacherUserId === actor.userId) {
      return;
    }
    const link = await tx.sectionSubject.findFirst({
      where: {
        schoolId,
        sectionId,
        subjectId,
        deletedAt: null,
        teacherUserId: actor.userId,
      },
      select: { id: true },
    });
    if (!link) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message: "Teachers may manage marks only for their assigned subjects or class.",
      });
    }
  }

  private async getAccessibleStudentIdsForFamily(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actor: AssessmentActor,
  ): Promise<string[]> {
    const ids = new Set<string>();
    if (actor.roles.includes("student")) {
      const own = await tx.student.findMany({
        where: { schoolId, userId: actor.userId, deletedAt: null },
        select: { id: true },
      });
      for (const s of own) ids.add(s.id);
    }
    if (actor.roles.includes("parent")) {
      const links = await tx.studentGuardian.findMany({
        where: {
          schoolId,
          guardian: { userId: actor.userId, deletedAt: null },
          student: { deletedAt: null },
        },
        select: { studentId: true },
      });
      for (const l of links) ids.add(l.studentId);
    }
    return [...ids];
  }

  private async autoUnpublishIfPublished(
    tx: Prisma.TransactionClient,
    schoolId: string,
    examId: string,
    classId: string,
    actorUserId: string,
    reason: string,
  ): Promise<boolean> {
    const release = await tx.examClassRelease.findUnique({
      where: { schoolId_examId_classId: { schoolId, examId, classId } },
    });
    if (release?.status !== "published") {
      return false;
    }
    await tx.examClassRelease.update({
      where: { id: release.id },
      data: {
        status: "revision_required",
        unpublishedAt: new Date(),
        unpublishedReason: reason,
      },
    });
    await tx.auditLog.create({
      data: {
        schoolId,
        userId: actorUserId,
        action: "ASSESSMENT.EXAM_CLASS_AUTO_UNPUBLISHED",
        resource: "EXAM_CLASS_RELEASE",
        resourceId: release.id,
        payload: { examId, classId, status: "revision_required", reason },
      },
    });
    return true;
  }

  // ------------------------------------------------------------------
  // Grading Schemes
  // ------------------------------------------------------------------

  async seedStartingTemplates(schoolId: string, actorUserId: string) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const templates = [CBSE_STYLE_TEMPLATE, ICSE_STYLE_TEMPLATE];
      const results = [];
      for (const tpl of templates) {
        const existing = await tx.gradingScheme.findFirst({
          where: { schoolId, name: tpl.name, deletedAt: null },
          include: { bands: { orderBy: { minPercentage: "desc" } } },
        });
        if (existing) {
          results.push(existing);
          continue;
        }
        const createdScheme = await tx.gradingScheme.create({
          data: {
            schoolId,
            name: tpl.name,
            templateSource: tpl.templateSource,
            isStartingTemplate: true,
            passPercentage: tpl.passPercentage,
          },
        });
        await tx.gradingBand.createMany({
          data: tpl.bands.map((b) => ({
            schoolId,
            schemeId: createdScheme.id,
            label: b.label,
            minPercentage: b.minPercentage,
            gradePoint: b.gradePoint,
            remark: b.remark ?? null,
          })),
        });
        const created = await tx.gradingScheme.findUniqueOrThrow({
          where: { id: createdScheme.id },
          include: { bands: { orderBy: { minPercentage: "desc" } } },
        });
        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ASSESSMENT.GRADING_SCHEME_SEEDED",
            resource: "GRADING_SCHEME",
            resourceId: created.id,
            payload: { templateSource: tpl.templateSource },
          },
        });
        results.push(created);
      }
      return results;
    });
  }

  async listGradingSchemes(schoolId: string) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      return tx.gradingScheme.findMany({
        where: { schoolId, deletedAt: null },
        include: { bands: { orderBy: { minPercentage: "desc" } } },
        orderBy: { createdAt: "asc" },
      });
    });
  }

  async createGradingScheme(schoolId: string, actorUserId: string, dto: CreateGradingSchemeDto) {
    try {
      validateLowerBoundBands(dto.bands, dto.passPercentage);
    } catch (err) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: err instanceof Error ? err.message : "Invalid grading bands",
      });
    }

    return this.prisma.withTenant(schoolId, async (tx) => {
      try {
        const createdScheme = await tx.gradingScheme.create({
          data: {
            schoolId,
            name: dto.name,
            templateSource: dto.templateSource,
            isStartingTemplate: dto.templateSource !== "custom",
            passPercentage: dto.passPercentage,
          },
        });
        await tx.gradingBand.createMany({
          data: dto.bands.map((b) => ({
            schoolId,
            schemeId: createdScheme.id,
            label: b.label,
            minPercentage: b.minPercentage,
            gradePoint: b.gradePoint,
            remark: b.remark ?? null,
          })),
        });
        const created = await tx.gradingScheme.findUniqueOrThrow({
          where: { id: createdScheme.id },
          include: { bands: { orderBy: { minPercentage: "desc" } } },
        });
        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ASSESSMENT.GRADING_SCHEME_CREATED",
            resource: "GRADING_SCHEME",
            resourceId: created.id,
            payload: { templateSource: dto.templateSource, passPercentage: dto.passPercentage },
          },
        });
        return created;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "A grading scheme with that name already exists.",
          });
        }
        throw err;
      }
    });
  }

  async updateGradingScheme(
    schoolId: string,
    schemeId: string,
    actorUserId: string,
    dto: UpdateGradingSchemeDto,
  ) {
    assertUuid(schemeId, "Grading scheme");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.gradingScheme.findFirst({
        where: { id: schemeId, schoolId, deletedAt: null },
        include: { bands: true },
      });
      if (!existing) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Grading scheme not found.",
        });
      }

      const nextPass = dto.passPercentage ?? Number(existing.passPercentage);
      const nextBands =
        dto.bands ??
        existing.bands.map((b) => ({
          label: b.label,
          minPercentage: Number(b.minPercentage),
          gradePoint: Number(b.gradePoint),
          remark: b.remark,
        }));

      try {
        validateLowerBoundBands(nextBands, nextPass);
      } catch (err) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: err instanceof Error ? err.message : "Invalid grading bands",
        });
      }

      if (dto.bands) {
        await tx.gradingBand.deleteMany({ where: { schoolId, schemeId } });
        await tx.gradingBand.createMany({
          data: dto.bands.map((b) => ({
            schoolId,
            schemeId,
            label: b.label,
            minPercentage: b.minPercentage,
            gradePoint: b.gradePoint,
            remark: b.remark ?? null,
          })),
        });
      }

      const updated = await tx.gradingScheme.update({
        where: { id: schemeId },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.passPercentage !== undefined ? { passPercentage: dto.passPercentage } : {}),
        },
        include: { bands: { orderBy: { minPercentage: "desc" } } },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ASSESSMENT.GRADING_SCHEME_UPDATED",
          resource: "GRADING_SCHEME",
          resourceId: updated.id,
          payload: { passPercentage: nextPass, bandCount: nextBands.length },
        },
      });
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Exams & Schedules
  // ------------------------------------------------------------------

  async listExams(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    filters: { academicYearId?: string; termId?: string },
  ) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const familyOnly = isFamilyOnly(actor.roles);
      return tx.exam.findMany({
        where: {
          schoolId,
          deletedAt: null,
          ...(filters.academicYearId ? { academicYearId: filters.academicYearId } : {}),
          ...(filters.termId ? { termId: filters.termId } : {}),
          ...(familyOnly
            ? {
                OR: [
                  { scheduleReleasedAt: { not: null } },
                  {
                    classReleases: { some: { status: { in: ["published", "revision_required"] } } },
                  },
                ],
              }
            : {}),
        },
        include: {
          classReleases: true,
          gradingScheme: { select: { id: true, name: true, templateSource: true } },
        },
        orderBy: { createdAt: "desc" },
      });
    });
  }

  async createExam(schoolId: string, actorUserId: string, dto: CreateExamDto) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const term = await tx.term.findFirst({
        where: { id: dto.termId, schoolId, academicYearId: dto.academicYearId, deletedAt: null },
      });
      if (!term) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Term not found for academic year.",
        });
      }
      const scheme = await tx.gradingScheme.findFirst({
        where: { id: dto.gradingSchemeId, schoolId, deletedAt: null },
      });
      if (!scheme) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Grading scheme not found.",
        });
      }
      try {
        const exam = await tx.exam.create({
          data: {
            schoolId,
            academicYearId: dto.academicYearId,
            termId: dto.termId,
            gradingSchemeId: dto.gradingSchemeId,
            name: dto.name,
            examType: dto.examType,
            weightage: dto.weightage,
          },
        });
        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ASSESSMENT.EXAM_CREATED",
            resource: "EXAM",
            resourceId: exam.id,
            payload: { examType: dto.examType, termId: dto.termId, weightage: dto.weightage },
          },
        });
        return exam;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "An exam with that name already exists in this term.",
          });
        }
        throw err;
      }
    });
  }

  async getExamDetail(
    schoolId: string,
    examId: string,
    actorUserId: string,
    permissions: string[],
  ) {
    assertUuid(examId, "Exam");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const exam = await tx.exam.findFirst({
        where: { id: examId, schoolId, deletedAt: null },
        include: {
          gradingScheme: { include: { bands: { orderBy: { minPercentage: "desc" } } } },
          classReleases: true,
          subjects: {
            where: { deletedAt: null },
            include: {
              section: { select: { id: true, name: true, classId: true } },
              subject: { select: { id: true, name: true, code: true } },
            },
            orderBy: [{ examDate: "asc" }, { startMinute: "asc" }],
          },
        },
      });
      if (!exam) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam not found." });
      }
      if (isFamilyOnly(actor.roles)) {
        const hasAnyPublished = exam.classReleases.some(
          (r) => r.status === "published" || r.status === "revision_required",
        );
        if (!exam.scheduleReleasedAt && !hasAnyPublished) {
          throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam not found." });
        }
      }
      return exam;
    });
  }

  async upsertExamSubject(
    schoolId: string,
    examId: string,
    actorUserId: string,
    dto: UpsertExamSubjectDto,
  ) {
    assertUuid(examId, "Exam");
    if (dto.endMinute <= dto.startMinute) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "endMinute must be greater than startMinute.",
      });
    }
    if (dto.passMarks !== null && dto.passMarks !== undefined && dto.passMarks > dto.maxMarks) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "passMarks cannot exceed maxMarks.",
      });
    }

    return this.prisma.withTenant(schoolId, async (tx) => {
      const exam = await tx.exam.findFirst({
        where: { id: examId, schoolId, deletedAt: null },
      });
      if (!exam) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam not found." });
      }
      const section = await tx.section.findFirst({
        where: {
          id: dto.sectionId,
          schoolId,
          academicYearId: exam.academicYearId,
          deletedAt: null,
        },
      });
      if (!section) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Section not found in exam academic year.",
        });
      }
      const subject = await tx.subject.findFirst({
        where: { id: dto.subjectId, schoolId, deletedAt: null },
      });
      if (!subject) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Subject not found." });
      }

      const existing = await tx.examSubject.findFirst({
        where: {
          schoolId,
          examId,
          sectionId: dto.sectionId,
          subjectId: dto.subjectId,
          deletedAt: null,
        },
      });

      const examDate = new Date(`${dto.examDate}T00:00:00.000Z`);
      const record = existing
        ? await tx.examSubject.update({
            where: { id: existing.id },
            data: {
              examDate,
              startMinute: dto.startMinute,
              endMinute: dto.endMinute,
              maxMarks: dto.maxMarks,
              passMarks: dto.passMarks ?? null,
            },
          })
        : await tx.examSubject.create({
            data: {
              schoolId,
              examId,
              sectionId: dto.sectionId,
              subjectId: dto.subjectId,
              examDate,
              startMinute: dto.startMinute,
              endMinute: dto.endMinute,
              maxMarks: dto.maxMarks,
              passMarks: dto.passMarks ?? null,
            },
          });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: existing ? "ASSESSMENT.EXAM_SUBJECT_UPDATED" : "ASSESSMENT.EXAM_SUBJECT_CREATED",
          resource: "EXAM_SUBJECT",
          resourceId: record.id,
          payload: {
            examId,
            sectionId: dto.sectionId,
            subjectId: dto.subjectId,
            maxMarks: dto.maxMarks,
          },
        },
      });
      return record;
    });
  }

  async deleteExamSubject(
    schoolId: string,
    examId: string,
    examSubjectId: string,
    actorUserId: string,
  ) {
    assertUuid(examId, "Exam");
    assertUuid(examSubjectId, "Exam subject");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.examSubject.findFirst({
        where: { id: examSubjectId, examId, schoolId, deletedAt: null },
      });
      if (!existing) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Exam subject schedule not found.",
        });
      }
      const markCount = await tx.examMark.count({
        where: { schoolId, examSubjectId },
      });
      if (markCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot remove an exam subject that already has marks entered.",
        });
      }
      await tx.examSubject.update({
        where: { id: examSubjectId },
        data: { deletedAt: new Date() },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ASSESSMENT.EXAM_SUBJECT_DELETED",
          resource: "EXAM_SUBJECT",
          resourceId: examSubjectId,
          payload: { examId, sectionId: existing.sectionId, subjectId: existing.subjectId },
        },
      });
      return { deleted: true };
    });
  }

  async releaseExamSchedule(schoolId: string, examId: string, actorUserId: string) {
    assertUuid(examId, "Exam");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const exam = await tx.exam.findFirst({
        where: { id: examId, schoolId, deletedAt: null },
      });
      if (!exam) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam not found." });
      }
      const updated = await tx.exam.update({
        where: { id: examId },
        data: {
          scheduleReleasedAt: exam.scheduleReleasedAt ?? new Date(),
          scheduleReleasedByUserId: exam.scheduleReleasedByUserId ?? actorUserId,
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ASSESSMENT.EXAM_SCHEDULE_RELEASED",
          resource: "EXAM",
          resourceId: examId,
          payload: { scheduleReleasedAt: updated.scheduleReleasedAt },
        },
      });
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Marks Entry, Lock & Principal-Only 2FA Unlock
  // ------------------------------------------------------------------

  async listSubjectMarks(
    schoolId: string,
    examId: string,
    examSubjectId: string,
    actorUserId: string,
    permissions: string[],
  ) {
    assertUuid(examId, "Exam");
    assertUuid(examSubjectId, "Exam subject");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const examSubject = await tx.examSubject.findFirst({
        where: { id: examSubjectId, examId, schoolId, deletedAt: null },
      });
      if (!examSubject) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Exam subject not found.",
        });
      }
      await this.assertTeacherAssignedToSubject(
        tx,
        schoolId,
        actor,
        examSubject.sectionId,
        examSubject.subjectId,
      );
      return tx.examMark.findMany({
        where: { schoolId, examSubjectId },
        include: {
          student: {
            select: { id: true, admissionNumber: true, firstName: true, lastName: true },
          },
        },
        orderBy: { createdAt: "asc" },
      });
    });
  }

  async saveSubjectMarks(
    schoolId: string,
    examId: string,
    examSubjectId: string,
    actorUserId: string,
    permissions: string[],
    dto: SaveSubjectMarksDto,
  ) {
    assertUuid(examId, "Exam");
    assertUuid(examSubjectId, "Exam subject");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const examSubject = await tx.examSubject.findFirst({
        where: { id: examSubjectId, examId, schoolId, deletedAt: null },
        include: {
          exam: { select: { academicYearId: true } },
          section: { select: { classId: true } },
        },
      });
      if (!examSubject) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Exam subject not found.",
        });
      }

      await this.assertTeacherAssignedToSubject(
        tx,
        schoolId,
        actor,
        examSubject.sectionId,
        examSubject.subjectId,
      );

      const maxMarks = Number(examSubject.maxMarks);
      const saved = [];
      let anyValueChanged = false;

      for (const entry of dto.entries) {
        if (entry.status === "present") {
          if (
            entry.marksObtained === null ||
            entry.marksObtained === undefined ||
            entry.marksObtained < 0 ||
            entry.marksObtained > maxMarks
          ) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: `Marks for present status must be between 0 and ${maxMarks}.`,
            });
          }
        } else if (entry.marksObtained !== null && entry.marksObtained !== undefined) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "marksObtained must be null for absent or exempt status.",
          });
        }

        const enrolled = await tx.enrollment.findFirst({
          where: {
            schoolId,
            academicYearId: examSubject.exam.academicYearId,
            sectionId: examSubject.sectionId,
            studentId: entry.studentId,
            status: "active",
            deletedAt: null,
          },
          select: { id: true },
        });
        if (!enrolled) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Student ${entry.studentId} is not actively enrolled in this section.`,
          });
        }

        const existing = await tx.examMark.findUnique({
          where: {
            schoolId_examSubjectId_studentId: {
              schoolId,
              examSubjectId,
              studentId: entry.studentId,
            },
          },
        });

        if (!existing) {
          if (entry.expectedVersion !== null) {
            throw new ConflictException({
              code: ErrorCode.CONFLICT,
              message: "Marks have already changed or do not match expected version.",
            });
          }
          try {
            const created = await tx.examMark.create({
              data: {
                schoolId,
                examSubjectId,
                studentId: entry.studentId,
                status: entry.status,
                marksObtained: entry.status === "present" ? entry.marksObtained : null,
                version: 1,
                enteredByUserId: actor.userId,
              },
            });
            anyValueChanged = true;
            await tx.auditLog.create({
              data: {
                schoolId,
                userId: actor.userId,
                action: "ASSESSMENT.EXAM_MARK_SAVED",
                resource: "EXAM_MARK",
                resourceId: created.id,
                payload: {
                  examSubjectId,
                  studentId: entry.studentId,
                  oldStatus: null,
                  oldMarks: null,
                  newStatus: created.status,
                  newMarks: created.marksObtained ? Number(created.marksObtained) : null,
                  version: created.version,
                },
              },
            });
            saved.push(created);
          } catch (err) {
            if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
              throw new ConflictException({
                code: ErrorCode.CONFLICT,
                message: "Concurrent marks save conflict detected. Reload and retry.",
              });
            }
            throw err;
          }
          continue;
        }

        if (existing.isLocked) {
          throw new ConflictException({
            code: ErrorCode.MARKS_LOCKED,
            message: "Marks are locked. Principal unlock or approved moderation is required.",
          });
        }
        if (entry.expectedVersion === null || existing.version !== entry.expectedVersion) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Marks were modified by another user. Reload and review before saving.",
          });
        }

        const nextMarks = entry.status === "present" ? (entry.marksObtained ?? 0) : null;
        const oldMarks = existing.marksObtained !== null ? Number(existing.marksObtained) : null;
        const changed = existing.status !== entry.status || oldMarks !== nextMarks;

        const updateRes = await tx.examMark.updateMany({
          where: { id: existing.id, schoolId, version: existing.version, isLocked: false },
          data: {
            status: entry.status,
            marksObtained: nextMarks,
            version: { increment: 1 },
            enteredByUserId: actor.userId,
          },
        });
        if (updateRes.count !== 1) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Concurrent marks update conflict detected.",
          });
        }

        const updated = await tx.examMark.findUniqueOrThrow({ where: { id: existing.id } });
        if (changed) {
          anyValueChanged = true;
          await tx.auditLog.create({
            data: {
              schoolId,
              userId: actor.userId,
              action: "ASSESSMENT.EXAM_MARK_SAVED",
              resource: "EXAM_MARK",
              resourceId: updated.id,
              payload: {
                examSubjectId,
                studentId: entry.studentId,
                oldStatus: existing.status,
                oldMarks,
                oldVersion: existing.version,
                newStatus: updated.status,
                newMarks: nextMarks,
                newVersion: updated.version,
              },
            },
          });
        }
        saved.push(updated);
      }

      if (anyValueChanged) {
        await this.autoUnpublishIfPublished(
          tx,
          schoolId,
          examId,
          examSubject.section.classId,
          actor.userId,
          "Marks updated after publishing",
        );
      }

      return saved;
    });
  }

  async lockSubjectMarks(
    schoolId: string,
    examId: string,
    examSubjectId: string,
    actorUserId: string,
    permissions: string[],
    dto: LockSubjectMarksDto,
  ) {
    assertUuid(examId, "Exam");
    assertUuid(examSubjectId, "Exam subject");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const examSubject = await tx.examSubject.findFirst({
        where: { id: examSubjectId, examId, schoolId, deletedAt: null },
      });
      if (!examSubject) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Exam subject not found.",
        });
      }
      await this.assertTeacherAssignedToSubject(
        tx,
        schoolId,
        actor,
        examSubject.sectionId,
        examSubject.subjectId,
      );

      const res = await tx.examMark.updateMany({
        where: {
          schoolId,
          examSubjectId,
          isLocked: false,
          ...(dto.studentIds ? { studentId: { in: dto.studentIds } } : {}),
        },
        data: {
          isLocked: true,
          lockedAt: new Date(),
          lockedByUserId: actor.userId,
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action: "ASSESSMENT.EXAM_MARKS_LOCKED",
          resource: "EXAM_SUBJECT",
          resourceId: examSubjectId,
          payload: { examId, lockedCount: res.count },
        },
      });
      return { lockedCount: res.count };
    });
  }

  async unlockSubjectMarks(
    schoolId: string,
    examId: string,
    examSubjectId: string,
    actorUserId: string,
    permissions: string[],
    dto: UnlockSubjectMarksDto,
  ) {
    assertUuid(examId, "Exam");
    assertUuid(examSubjectId, "Exam subject");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      if (!actor.roles.includes("principal")) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
          message: "Only a principal may unlock locked exam marks.",
        });
      }

      const principal = await tx.user.findFirst({
        where: { id: actor.userId, schoolId, deletedAt: null, isActive: true },
        select: { isTwoFactorEnabled: true },
      });
      if (!principal?.isTwoFactorEnabled) {
        throw new ForbiddenException({
          code: ErrorCode.TWO_FACTOR_REQUIRED,
          message: "Two-factor authentication is required to unlock marks.",
        });
      }

      const examSubject = await tx.examSubject.findFirst({
        where: { id: examSubjectId, examId, schoolId, deletedAt: null },
      });
      if (!examSubject) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Exam subject not found.",
        });
      }

      const res = await tx.examMark.updateMany({
        where: {
          schoolId,
          examSubjectId,
          isLocked: true,
          ...(dto.studentIds ? { studentId: { in: dto.studentIds } } : {}),
        },
        data: {
          isLocked: false,
          lockedAt: null,
          lockedByUserId: null,
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action: "ASSESSMENT.EXAM_MARKS_UNLOCKED",
          resource: "EXAM_SUBJECT",
          resourceId: examSubjectId,
          payload: { examId, unlockedCount: res.count, reason: dto.reason },
        },
      });
      return { unlockedCount: res.count };
    });
  }

  // ------------------------------------------------------------------
  // Moderations & Disputes
  // ------------------------------------------------------------------

  async createModeration(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    dto: CreateModerationDto,
  ) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const mark = await tx.examMark.findFirst({
        where: { id: dto.examMarkId, schoolId },
        include: { examSubject: true },
      });
      if (!mark) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam mark not found." });
      }
      await this.assertTeacherAssignedToSubject(
        tx,
        schoolId,
        actor,
        mark.examSubject.sectionId,
        mark.examSubject.subjectId,
      );

      const maxMarks = Number(mark.examSubject.maxMarks);
      if (dto.proposedStatus === "present") {
        if (
          dto.proposedMarks === null ||
          dto.proposedMarks === undefined ||
          dto.proposedMarks < 0 ||
          dto.proposedMarks > maxMarks
        ) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `proposedMarks must be between 0 and ${maxMarks}.`,
          });
        }
      } else if (dto.proposedMarks !== null && dto.proposedMarks !== undefined) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "proposedMarks must be null for absent or exempt status.",
        });
      }

      const mod = await tx.markModeration.create({
        data: {
          schoolId,
          examMarkId: dto.examMarkId,
          proposedStatus: dto.proposedStatus,
          proposedMarks: dto.proposedStatus === "present" ? dto.proposedMarks : null,
          reason: dto.reason,
          status: "pending",
          requestedByUserId: actor.userId,
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action: "ASSESSMENT.MARK_MODERATION_REQUESTED",
          resource: "MARK_MODERATION",
          resourceId: mod.id,
          payload: {
            examMarkId: dto.examMarkId,
            proposedStatus: dto.proposedStatus,
            proposedMarks: mod.proposedMarks ? Number(mod.proposedMarks) : null,
          },
        },
      });
      return mod;
    });
  }

  async listModerations(schoolId: string, actorUserId: string, permissions: string[]) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      if (isStaffAdmin(actor.roles)) {
        return tx.markModeration.findMany({
          where: { schoolId },
          orderBy: { createdAt: "desc" },
        });
      }
      if (actor.roles.includes("teacher")) {
        return tx.markModeration.findMany({
          where: { schoolId, requestedByUserId: actor.userId },
          orderBy: { createdAt: "desc" },
        });
      }
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message: "Only staff may view mark moderations.",
      });
    });
  }

  async reviewModeration(
    schoolId: string,
    moderationId: string,
    actorUserId: string,
    permissions: string[],
    dto: ReviewModerationDto,
  ) {
    assertUuid(moderationId, "Moderation");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      if (!actor.roles.includes("principal")) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
          message: "Only a principal may approve or reject mark moderations.",
        });
      }

      const principal = await tx.user.findFirst({
        where: { id: actor.userId, schoolId, deletedAt: null, isActive: true },
        select: { isTwoFactorEnabled: true },
      });
      if (!principal?.isTwoFactorEnabled) {
        throw new ForbiddenException({
          code: ErrorCode.TWO_FACTOR_REQUIRED,
          message: "Two-factor authentication is required to review mark moderations.",
        });
      }

      const mod = await tx.markModeration.findFirst({
        where: { id: moderationId, schoolId },
        include: {
          examMark: {
            include: {
              examSubject: { include: { section: { select: { classId: true } } } },
            },
          },
        },
      });
      if (!mod) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Mark moderation not found.",
        });
      }
      if (mod.status !== "pending") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Moderation has already been reviewed.",
        });
      }
      if (mod.requestedByUserId === actor.userId) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You cannot approve or reject your own moderation request.",
        });
      }

      const reviewed = await tx.markModeration.update({
        where: { id: moderationId },
        data: {
          status: dto.decision,
          reviewedByUserId: actor.userId,
          reviewedAt: new Date(),
          reviewNote: dto.reviewNote ?? null,
        },
      });

      if (dto.decision === "approved") {
        const mark = mod.examMark;
        const oldMarks = mark.marksObtained !== null ? Number(mark.marksObtained) : null;
        const nextMarks =
          mod.proposedStatus === "present" && mod.proposedMarks !== null
            ? Number(mod.proposedMarks)
            : null;
        const changed = mark.status !== mod.proposedStatus || oldMarks !== nextMarks;

        if (changed) {
          const updatedMark = await tx.examMark.update({
            where: { id: mark.id },
            data: {
              status: mod.proposedStatus,
              marksObtained: nextMarks,
              version: { increment: 1 },
            },
          });
          await tx.auditLog.create({
            data: {
              schoolId,
              userId: actor.userId,
              action: "ASSESSMENT.EXAM_MARK_MODERATED",
              resource: "EXAM_MARK",
              resourceId: mark.id,
              payload: {
                examSubjectId: mark.examSubjectId,
                studentId: mark.studentId,
                oldStatus: mark.status,
                oldMarks,
                oldVersion: mark.version,
                newStatus: updatedMark.status,
                newMarks: nextMarks,
                newVersion: updatedMark.version,
                moderationId,
              },
            },
          });

          await this.autoUnpublishIfPublished(
            tx,
            schoolId,
            mark.examSubject.examId,
            mark.examSubject.section.classId,
            actor.userId,
            "Published mark changed via approved moderation",
          );
        }
      }

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action:
            dto.decision === "approved"
              ? "ASSESSMENT.MARK_MODERATION_APPROVED"
              : "ASSESSMENT.MARK_MODERATION_REJECTED",
          resource: "MARK_MODERATION",
          resourceId: moderationId,
          payload: { status: dto.decision, examMarkId: mod.examMarkId },
        },
      });
      return reviewed;
    });
  }

  async raiseDispute(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    dto: RaiseDisputeDto,
  ) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const mark = await tx.examMark.findFirst({
        where: { id: dto.examMarkId, schoolId },
        include: {
          examSubject: { include: { section: { select: { classId: true } } } },
        },
      });
      if (!mark) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam mark not found." });
      }

      const accessibleStudents = await this.getAccessibleStudentIdsForFamily(tx, schoolId, actor);
      if (!accessibleStudents.includes(mark.studentId)) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
          message: "You may raise a dispute only for your own or linked child's published marks.",
        });
      }

      const release = await tx.examClassRelease.findUnique({
        where: {
          schoolId_examId_classId: {
            schoolId,
            examId: mark.examSubject.examId,
            classId: mark.examSubject.section.classId,
          },
        },
      });
      if (release?.status !== "published") {
        throw new ConflictException({
          code: ErrorCode.RESULTS_NOT_PUBLISHED,
          message: "Disputes may be raised only on published results.",
        });
      }

      const dispute = await tx.markDispute.create({
        data: {
          schoolId,
          examMarkId: dto.examMarkId,
          raisedByUserId: actor.userId,
          reason: dto.reason,
          status: "open",
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action: "ASSESSMENT.MARK_DISPUTE_RAISED",
          resource: "MARK_DISPUTE",
          resourceId: dispute.id,
          payload: { examMarkId: dto.examMarkId, studentId: mark.studentId },
        },
      });
      return dispute;
    });
  }

  async listDisputes(schoolId: string, actorUserId: string, permissions: string[]) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      if (isFamilyOnly(actor.roles)) {
        const studentIds = await this.getAccessibleStudentIdsForFamily(tx, schoolId, actor);
        return tx.markDispute.findMany({
          where: { schoolId, examMark: { studentId: { in: studentIds } } },
          orderBy: { createdAt: "desc" },
        });
      }
      return tx.markDispute.findMany({
        where: { schoolId },
        orderBy: { createdAt: "desc" },
      });
    });
  }

  async resolveDispute(
    schoolId: string,
    disputeId: string,
    actorUserId: string,
    permissions: string[],
    dto: ResolveDisputeDto,
  ) {
    assertUuid(disputeId, "Dispute");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const dispute = await tx.markDispute.findFirst({
        where: { id: disputeId, schoolId },
        include: { examMark: { include: { examSubject: true } } },
      });
      if (!dispute) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Dispute not found." });
      }
      if (dispute.status !== "open") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Dispute has already been resolved or rejected.",
        });
      }
      await this.assertTeacherAssignedToSubject(
        tx,
        schoolId,
        actor,
        dispute.examMark.examSubject.sectionId,
        dispute.examMark.examSubject.subjectId,
      );

      let moderationId: string | null = null;
      if (dto.action === "propose_moderation") {
        if (!dto.proposedStatus) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "proposedStatus is required when proposing a moderation.",
          });
        }
        const maxMarks = Number(dispute.examMark.examSubject.maxMarks);
        if (
          dto.proposedStatus === "present" &&
          (dto.proposedMarks === null ||
            dto.proposedMarks === undefined ||
            dto.proposedMarks < 0 ||
            dto.proposedMarks > maxMarks)
        ) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `proposedMarks must be between 0 and ${maxMarks}.`,
          });
        }
        // Disputes never edit marks directly; they create a pending moderation for principal review.
        const mod = await tx.markModeration.create({
          data: {
            schoolId,
            examMarkId: dispute.examMarkId,
            proposedStatus: dto.proposedStatus,
            proposedMarks: dto.proposedStatus === "present" ? dto.proposedMarks : null,
            reason: `Dispute ${dispute.id}: ${dto.resolutionNote}`,
            status: "pending",
            requestedByUserId: actor.userId,
          },
        });
        moderationId = mod.id;
      }

      const nextStatus = dto.action === "propose_moderation" ? "resolved" : "rejected";
      const updated = await tx.markDispute.update({
        where: { id: disputeId },
        data: {
          status: nextStatus,
          resolutionNote: dto.resolutionNote,
          resolvedByUserId: actor.userId,
          resolvedAt: new Date(),
          moderationId,
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action:
            nextStatus === "resolved"
              ? "ASSESSMENT.MARK_DISPUTE_RESOLVED"
              : "ASSESSMENT.MARK_DISPUTE_REJECTED",
          resource: "MARK_DISPUTE",
          resourceId: disputeId,
          payload: { status: nextStatus, moderationId },
        },
      });
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Per-Class Publish / Unpublish & SQL RANK()
  // ------------------------------------------------------------------

  async publishExamClass(schoolId: string, examId: string, classId: string, actorUserId: string) {
    assertUuid(examId, "Exam");
    assertUuid(classId, "Class");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const exam = await tx.exam.findFirst({
        where: { id: examId, schoolId, deletedAt: null },
        include: {
          gradingScheme: { include: { bands: { orderBy: { minPercentage: "desc" } } } },
        },
      });
      if (!exam) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Exam not found." });
      }

      const sections = await tx.section.findMany({
        where: { schoolId, classId, academicYearId: exam.academicYearId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (sections.length === 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "No sections found for this class in the exam's academic year.",
        });
      }
      const sectionIds = sections.map((s) => s.id);

      const examSubjects = await tx.examSubject.findMany({
        where: { schoolId, examId, sectionId: { in: sectionIds }, deletedAt: null },
      });
      if (examSubjects.length === 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "No exam subjects are scheduled for this class.",
        });
      }

      const enrollments = await tx.enrollment.findMany({
        where: {
          schoolId,
          academicYearId: exam.academicYearId,
          sectionId: { in: sectionIds },
          status: "active",
          deletedAt: null,
        },
        select: { studentId: true, sectionId: true },
      });
      if (enrollments.length === 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "No active enrolled students found for this class.",
        });
      }

      const examSubjectIds = examSubjects.map((es) => es.id);
      const allMarks = await tx.examMark.findMany({
        where: { schoolId, examSubjectId: { in: examSubjectIds } },
      });
      const markByKey = new Map(allMarks.map((m) => [`${m.examSubjectId}:${m.studentId}`, m]));

      const missingMarks: Array<{ examSubjectId: string; studentId: string }> = [];
      const unlockedMarks: Array<{ examMarkId: string; examSubjectId: string; studentId: string }> =
        [];

      for (const enr of enrollments) {
        const sectionSubjects = examSubjects.filter((es) => es.sectionId === enr.sectionId);
        for (const es of sectionSubjects) {
          const mark = markByKey.get(`${es.id}:${enr.studentId}`);
          if (!mark) {
            missingMarks.push({ examSubjectId: es.id, studentId: enr.studentId });
          } else if (!mark.isLocked) {
            unlockedMarks.push({
              examMarkId: mark.id,
              examSubjectId: es.id,
              studentId: enr.studentId,
            });
          }
        }
      }

      const pendingModerations = await tx.markModeration.findMany({
        where: {
          schoolId,
          status: "pending",
          examMark: { examSubjectId: { in: examSubjectIds } },
        },
        select: { id: true, examMarkId: true },
      });

      if (missingMarks.length > 0 || unlockedMarks.length > 0 || pendingModerations.length > 0) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message:
            "Cannot publish class results until all marks are entered, locked, and pending moderations are resolved.",
          details: {
            missingMarksCount: missingMarks.length,
            missingMarks: missingMarks.slice(0, 20),
            unlockedMarksCount: unlockedMarks.length,
            unlockedMarks: unlockedMarks.slice(0, 20),
            pendingModerationsCount: pendingModerations.length,
            pendingModerations,
          },
        });
      }

      const schemeSnapshot = this.toSchemeConfig(exam.gradingScheme);
      const schemeSnapshotJson = schemeSnapshot as unknown as Prisma.InputJsonValue;

      await tx.examStudentResult.deleteMany({
        where: { schoolId, examId, classId },
      });

      for (const enr of enrollments) {
        const sectionSubjects = examSubjects.filter((es) => es.sectionId === enr.sectionId);
        const subjectInputs = sectionSubjects.map((es) => {
          const mark = markByKey.get(`${es.id}:${enr.studentId}`);
          if (!mark) {
            throw new ConflictException({
              code: ErrorCode.CONFLICT,
              message: "Missing mark encountered during publish.",
            });
          }
          return {
            examSubjectId: es.id,
            maxMarks: Number(es.maxMarks),
            passMarks: es.passMarks !== null ? Number(es.passMarks) : null,
            status: mark.status as MarkStatus,
            marksObtained: mark.marksObtained !== null ? Number(mark.marksObtained) : null,
          };
        });

        const evaluated = evaluateStudentExamResult(subjectInputs, schemeSnapshot);
        await tx.examStudentResult.create({
          data: {
            schoolId,
            examId,
            classId,
            sectionId: enr.sectionId,
            studentId: enr.studentId,
            totalObtained: evaluated.totalObtained,
            totalMax: evaluated.totalMax,
            percentage: evaluated.percentage,
            grade: evaluated.grade,
            gradePoint: evaluated.gradePoint,
            passed: evaluated.passed,
            sectionRank: null,
            classRank: null,
            schemeSnapshotJson,
          },
        });
      }

      // Compute SQL RANK() for section_rank and class_rank (1, 2, 2, 4; null percentage excluded)
      await tx.$executeRaw`
        WITH ranked AS (
          SELECT
            id,
            RANK() OVER (PARTITION BY section_id ORDER BY percentage DESC) AS sec_rk,
            RANK() OVER (PARTITION BY class_id ORDER BY percentage DESC) AS cls_rk
          FROM exam_student_results
          WHERE school_id = ${schoolId}::uuid
            AND exam_id = ${examId}::uuid
            AND class_id = ${classId}::uuid
            AND percentage IS NOT NULL
        )
        UPDATE exam_student_results r
        SET
          section_rank = ranked.sec_rk,
          class_rank = ranked.cls_rk
        FROM ranked
        WHERE r.id = ranked.id
      `;

      const release = await tx.examClassRelease.upsert({
        where: { schoolId_examId_classId: { schoolId, examId, classId } },
        create: {
          schoolId,
          examId,
          classId,
          status: "published",
          publishedAt: new Date(),
          publishedByUserId: actorUserId,
          schemeSnapshotJson,
        },
        update: {
          status: "published",
          publishedAt: new Date(),
          publishedByUserId: actorUserId,
          unpublishedAt: null,
          unpublishedReason: null,
          schemeSnapshotJson,
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ASSESSMENT.EXAM_CLASS_PUBLISHED",
          resource: "EXAM_CLASS_RELEASE",
          resourceId: release.id,
          payload: { examId, classId, studentCount: enrollments.length },
        },
      });

      return release;
    });
  }

  async unpublishExamClass(
    schoolId: string,
    examId: string,
    classId: string,
    actorUserId: string,
    dto: UnpublishClassDto,
  ) {
    assertUuid(examId, "Exam");
    assertUuid(classId, "Class");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const release = await tx.examClassRelease.findUnique({
        where: { schoolId_examId_classId: { schoolId, examId, classId } },
      });
      if (!release || release.status === "unpublished") {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Published class release not found.",
        });
      }
      const updated = await tx.examClassRelease.update({
        where: { id: release.id },
        data: {
          status: "unpublished",
          unpublishedAt: new Date(),
          unpublishedReason: dto.reason,
        },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ASSESSMENT.EXAM_CLASS_UNPUBLISHED",
          resource: "EXAM_CLASS_RELEASE",
          resourceId: release.id,
          payload: { examId, classId, reason: dto.reason },
        },
      });
      return updated;
    });
  }

  // ------------------------------------------------------------------
  // Results & Term Weighted Results
  // ------------------------------------------------------------------

  async getExamClassResults(
    schoolId: string,
    examId: string,
    classId: string,
    actorUserId: string,
    permissions: string[],
  ) {
    assertUuid(examId, "Exam");
    assertUuid(classId, "Class");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const release = await tx.examClassRelease.findUnique({
        where: { schoolId_examId_classId: { schoolId, examId, classId } },
      });

      const familyOnly = isFamilyOnly(actor.roles);
      if (familyOnly) {
        if (!release || release.status === "unpublished") {
          throw new ConflictException({
            code: ErrorCode.RESULTS_NOT_PUBLISHED,
            message: "Results have not been published for this class yet.",
          });
        }
        if (release.status === "revision_required") {
          return {
            releaseStatus: "revision_required" as const,
            message: "Results are being revised",
            results: [],
          };
        }
        const studentIds = await this.getAccessibleStudentIdsForFamily(tx, schoolId, actor);
        const rows = await tx.examStudentResult.findMany({
          where: { schoolId, examId, classId, studentId: { in: studentIds } },
          orderBy: [{ classRank: "asc" }, { studentId: "asc" }],
        });
        return {
          releaseStatus: "published" as const,
          message: null,
          results: rows,
        };
      }

      const rows = await tx.examStudentResult.findMany({
        where: { schoolId, examId, classId },
        orderBy: [{ classRank: "asc" }, { studentId: "asc" }],
      });
      return {
        releaseStatus: (release?.status ?? "unpublished") as
          | "unpublished"
          | "published"
          | "revision_required",
        unpublishedReason: release?.unpublishedReason ?? null,
        results: rows,
      };
    });
  }

  async getTermWeightedResults(
    schoolId: string,
    termId: string,
    classId: string,
    gradingSchemeId: string,
    actorUserId: string,
    permissions: string[],
  ) {
    assertUuid(termId, "Term");
    assertUuid(classId, "Class");
    assertUuid(gradingSchemeId, "Grading scheme");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const actor = await this.resolveActor(tx, schoolId, actorUserId, permissions);
      const scheme = await tx.gradingScheme.findFirst({
        where: { id: gradingSchemeId, schoolId, deletedAt: null },
        include: { bands: { orderBy: { minPercentage: "desc" } } },
      });
      if (!scheme) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Grading scheme not found.",
        });
      }

      const exams = await tx.exam.findMany({
        where: {
          schoolId,
          termId,
          deletedAt: null,
          classReleases: { some: { classId, status: "published" } },
        },
        include: {
          studentResults: { where: { schoolId, classId } },
        },
      });

      if (exams.length === 0) {
        return { results: [] };
      }

      try {
        validateTermExamWeights(exams.map((e) => Number(e.weightage)));
      } catch (err) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: err instanceof Error ? err.message : "Invalid term exam weightages.",
        });
      }

      const byStudent = new Map<
        string,
        Array<{ studentId: string; weightage: number; percentage: number | null; passed: boolean }>
      >();
      for (const exam of exams) {
        for (const res of exam.studentResults) {
          const list = byStudent.get(res.studentId) ?? [];
          list.push({
            studentId: res.studentId,
            weightage: Number(exam.weightage),
            percentage: res.percentage !== null ? Number(res.percentage) : null,
            passed: res.passed,
          });
          byStudent.set(res.studentId, list);
        }
      }

      let computed = computeTermWeightedResults(byStudent, this.toSchemeConfig(scheme));
      if (isFamilyOnly(actor.roles)) {
        const studentIds = new Set(
          await this.getAccessibleStudentIdsForFamily(tx, schoolId, actor),
        );
        computed = computed.filter((r) => studentIds.has(r.studentId));
      }
      return { results: computed };
    });
  }
}
