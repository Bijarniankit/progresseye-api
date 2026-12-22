import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import type {
  AcademicDeleteResponseDto,
  AcademicYearResponseDto,
  AssignTeacherDto,
  CreateAcademicYearDto,
  CreateSchoolClassDto,
  CreateSectionDto,
  CreateSectionSubjectDto,
  CreateSubjectDto,
  CreateTermDto,
  ListAcademicQueryDto,
  ListSectionsQueryDto,
  SchoolClassResponseDto,
  SectionResponseDto,
  SectionSubjectResponseDto,
  SubjectResponseDto,
  TeacherOptionDto,
  TeacherSummaryDto,
  TermResponseDto,
  UpdateAcademicYearDto,
  UpdateSchoolClassDto,
  UpdateSectionDto,
  UpdateSubjectDto,
  UpdateTermDto,
} from "../dto/academic.dto";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toDateOnlyString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function isPrismaUniqueError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

type TeacherWithRoles = {
  id: string;
  firstName: string;
  lastName: string;
  isActive: boolean;
  deletedAt: Date | null;
  userRoles: Array<{
    role: {
      slug: string;
      deletedAt: Date | null;
    };
  }>;
};

@Injectable()
export class AcademicService {
  constructor(private readonly prisma: PrismaService) {}

  private assertUuid(id: string, label: string): void {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException(`${label} not found`);
    }
  }

  private formatTeacherSummary(
    user: TeacherWithRoles | null | undefined,
  ): TeacherSummaryDto | null {
    if (!user) return null;
    let unavailableReason: "inactive" | "deleted" | "role_removed" | null = null;
    if (user.deletedAt !== null) {
      unavailableReason = "deleted";
    } else if (!user.isActive) {
      unavailableReason = "inactive";
    } else if (
      !user.userRoles.some((ur) => ur.role.slug === "teacher" && ur.role.deletedAt === null)
    ) {
      unavailableReason = "role_removed";
    }
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      isAvailable: unavailableReason === null,
      unavailableReason,
    };
  }

  private formatAcademicYear(year: {
    id: string;
    name: string;
    startDate: Date;
    endDate: Date;
    isCurrent: boolean;
    createdAt: Date;
    updatedAt: Date;
  }): AcademicYearResponseDto {
    return {
      id: year.id,
      name: year.name,
      startDate: toDateOnlyString(year.startDate),
      endDate: toDateOnlyString(year.endDate),
      isCurrent: year.isCurrent,
      createdAt: year.createdAt.toISOString(),
      updatedAt: year.updatedAt.toISOString(),
    };
  }

  private formatTerm(term: {
    id: string;
    academicYearId: string;
    name: string;
    startDate: Date;
    endDate: Date;
    sortOrder: number;
    createdAt: Date;
    updatedAt: Date;
  }): TermResponseDto {
    return {
      id: term.id,
      academicYearId: term.academicYearId,
      name: term.name,
      startDate: toDateOnlyString(term.startDate),
      endDate: toDateOnlyString(term.endDate),
      sortOrder: term.sortOrder,
      createdAt: term.createdAt.toISOString(),
      updatedAt: term.updatedAt.toISOString(),
    };
  }

  private formatSchoolClass(cls: {
    id: string;
    name: string;
    code: string | null;
    sortOrder: number;
    createdAt: Date;
    updatedAt: Date;
  }): SchoolClassResponseDto {
    return {
      id: cls.id,
      name: cls.name,
      code: cls.code,
      sortOrder: cls.sortOrder,
      createdAt: cls.createdAt.toISOString(),
      updatedAt: cls.updatedAt.toISOString(),
    };
  }

  private formatSection(section: {
    id: string;
    academicYearId: string;
    classId: string;
    name: string;
    capacity: number | null;
    createdAt: Date;
    updatedAt: Date;
    academicYear: { name: string };
    schoolClass: { name: string };
    classTeacher: TeacherWithRoles | null;
  }): SectionResponseDto {
    return {
      id: section.id,
      academicYearId: section.academicYearId,
      academicYearName: section.academicYear.name,
      classId: section.classId,
      className: section.schoolClass.name,
      name: section.name,
      displayName: `${section.schoolClass.name}-${section.name}`,
      capacity: section.capacity,
      classTeacher: this.formatTeacherSummary(section.classTeacher),
      createdAt: section.createdAt.toISOString(),
      updatedAt: section.updatedAt.toISOString(),
    };
  }

  private formatSubject(subject: {
    id: string;
    name: string;
    code: string;
    isElective: boolean;
    createdAt: Date;
    updatedAt: Date;
  }): SubjectResponseDto {
    return {
      id: subject.id,
      name: subject.name,
      code: subject.code,
      isElective: subject.isElective,
      createdAt: subject.createdAt.toISOString(),
      updatedAt: subject.updatedAt.toISOString(),
    };
  }

  private formatSectionSubject(link: {
    id: string;
    sectionId: string;
    subjectId: string;
    createdAt: Date;
    updatedAt: Date;
    subject: { name: string; code: string; isElective: boolean };
    teacher: TeacherWithRoles | null;
  }): SectionSubjectResponseDto {
    return {
      id: link.id,
      sectionId: link.sectionId,
      subjectId: link.subjectId,
      subjectName: link.subject.name,
      subjectCode: link.subject.code,
      isElective: link.subject.isElective,
      teacher: this.formatTeacherSummary(link.teacher),
      createdAt: link.createdAt.toISOString(),
      updatedAt: link.updatedAt.toISOString(),
    };
  }

  private async lockAcademicYearForUpdate(
    tx: Prisma.TransactionClient,
    schoolId: string,
    yearId: string,
  ): Promise<{ id: string; startDate: Date; endDate: Date; isCurrent: boolean }> {
    const rows = await tx.$queryRaw<
      Array<{ id: string; start_date: Date; end_date: Date; is_current: boolean }>
    >`
      SELECT id, start_date, end_date, is_current
      FROM academic_years
      WHERE school_id = ${schoolId}::uuid AND id = ${yearId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundException("Academic year not found");
    }
    return {
      id: row.id,
      startDate: row.start_date,
      endDate: row.end_date,
      isCurrent: row.is_current,
    };
  }

  private async lockClassForUpdate(
    tx: Prisma.TransactionClient,
    schoolId: string,
    classId: string,
  ): Promise<{ id: string }> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM classes
      WHERE school_id = ${schoolId}::uuid AND id = ${classId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundException("Class not found");
    }
    return row;
  }

  private async lockSectionForUpdate(
    tx: Prisma.TransactionClient,
    schoolId: string,
    sectionId: string,
  ): Promise<{ id: string }> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM sections
      WHERE school_id = ${schoolId}::uuid AND id = ${sectionId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundException("Section not found");
    }
    return row;
  }

  private async lockSubjectForUpdate(
    tx: Prisma.TransactionClient,
    schoolId: string,
    subjectId: string,
  ): Promise<{ id: string }> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM subjects
      WHERE school_id = ${schoolId}::uuid AND id = ${subjectId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundException("Subject not found");
    }
    return row;
  }

  private async assertValidTeacherInTenant(
    tx: Prisma.TransactionClient,
    schoolId: string,
    teacherUserId: string,
  ): Promise<void> {
    const user = await tx.user.findFirst({
      where: {
        id: teacherUserId,
        schoolId,
        deletedAt: null,
        isActive: true,
      },
      include: {
        userRoles: {
          include: {
            role: {
              select: { slug: true, deletedAt: true },
            },
          },
        },
      },
    });
    if (!user) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Assigned teacher must be an active user in this school",
      });
    }
    const hasTeacherRole = user.userRoles.some(
      (ur) => ur.role.slug === "teacher" && ur.role.deletedAt === null,
    );
    if (!hasTeacherRole) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Assigned user must hold the teacher role",
      });
    }
  }

  // =========================================================
  // Academic Years
  // =========================================================

  async listAcademicYears(
    schoolId: string,
    query: ListAcademicQueryDto,
  ): Promise<AcademicYearResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const years = await tx.academicYear.findMany({
        where: { schoolId, deletedAt: null },
        orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      });
      return years.map((y) => this.formatAcademicYear(y));
    });
  }

  async createAcademicYear(
    schoolId: string,
    actorUserId: string,
    dto: CreateAcademicYearDto,
  ): Promise<AcademicYearResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        let previousCurrentYearId: string | null = null;
        if (dto.isCurrent) {
          const existingCurrent = await tx.academicYear.findFirst({
            where: { schoolId, isCurrent: true, deletedAt: null },
            select: { id: true },
          });
          if (existingCurrent) {
            previousCurrentYearId = existingCurrent.id;
            await this.lockAcademicYearForUpdate(tx, schoolId, existingCurrent.id);
            await tx.academicYear.update({
              where: { id: existingCurrent.id },
              data: { isCurrent: false },
            });
          }
        }

        const created = await tx.academicYear.create({
          data: {
            schoolId,
            name: dto.name,
            startDate: parseDateOnly(dto.startDate),
            endDate: parseDateOnly(dto.endDate),
            isCurrent: dto.isCurrent,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ACADEMIC_YEAR_CREATE",
            resource: "ACADEMIC_YEAR",
            resourceId: created.id,
            payload: {
              name: created.name,
              startDate: dto.startDate,
              endDate: dto.endDate,
              isCurrent: created.isCurrent,
              previousCurrentYearId,
            },
          },
        });

        return this.formatAcademicYear(created);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "An academic year with that name or active status already exists.",
        });
      }
      throw err;
    }
  }

  async updateAcademicYear(
    schoolId: string,
    actorUserId: string,
    yearId: string,
    dto: UpdateAcademicYearDto,
  ): Promise<AcademicYearResponseDto> {
    this.assertUuid(yearId, "Academic year");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const locked = await this.lockAcademicYearForUpdate(tx, schoolId, yearId);
        const nextStart = dto.startDate ? parseDateOnly(dto.startDate) : locked.startDate;
        const nextEnd = dto.endDate ? parseDateOnly(dto.endDate) : locked.endDate;
        if (nextStart >= nextEnd) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "startDate must be strictly before endDate",
          });
        }

        // Ensure no existing term falls outside the updated year bounds
        const outOfBoundsTerm = await tx.term.findFirst({
          where: {
            schoolId,
            academicYearId: yearId,
            deletedAt: null,
            OR: [{ startDate: { lt: nextStart } }, { endDate: { gt: nextEnd } }],
          },
          select: { id: true, name: true },
        });
        if (outOfBoundsTerm) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Updated dates would exclude existing term '${outOfBoundsTerm.name}'`,
          });
        }

        const updated = await tx.academicYear.update({
          where: { id: yearId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.startDate !== undefined ? { startDate: nextStart } : {}),
            ...(dto.endDate !== undefined ? { endDate: nextEnd } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ACADEMIC_YEAR_UPDATE",
            resource: "ACADEMIC_YEAR",
            resourceId: updated.id,
            payload: {
              name: updated.name,
              startDate: toDateOnlyString(updated.startDate),
              endDate: toDateOnlyString(updated.endDate),
            },
          },
        });

        return this.formatAcademicYear(updated);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "An academic year with that name already exists.",
        });
      }
      throw err;
    }
  }

  async activateAcademicYear(
    schoolId: string,
    actorUserId: string,
    yearId: string,
  ): Promise<AcademicYearResponseDto> {
    this.assertUuid(yearId, "Academic year");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const target = await this.lockAcademicYearForUpdate(tx, schoolId, yearId);
        if (target.isCurrent) {
          const existing = await tx.academicYear.findUniqueOrThrow({ where: { id: yearId } });
          return this.formatAcademicYear(existing);
        }

        const currentActive = await tx.academicYear.findFirst({
          where: { schoolId, isCurrent: true, deletedAt: null },
          select: { id: true },
        });

        if (currentActive) {
          const lockedCurrent = await this.lockAcademicYearForUpdate(
            tx,
            schoolId,
            currentActive.id,
          );
          if (!lockedCurrent.isCurrent) {
            throw new ConflictException({
              code: ErrorCode.CONFLICT,
              message: "Another academic year was activated concurrently. Refresh and retry.",
            });
          }
          await tx.academicYear.update({
            where: { id: lockedCurrent.id },
            data: { isCurrent: false },
          });
        }

        const activated = await tx.academicYear.update({
          where: { id: yearId },
          data: { isCurrent: true },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ACADEMIC_YEAR_ACTIVATE",
            resource: "ACADEMIC_YEAR",
            resourceId: activated.id,
            payload: {
              previousCurrentYearId: currentActive?.id ?? null,
              newCurrentYearId: activated.id,
            },
          },
        });

        return this.formatAcademicYear(activated);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Another academic year was activated concurrently. Refresh and retry.",
        });
      }
      throw err;
    }
  }

  async deleteAcademicYear(
    schoolId: string,
    actorUserId: string,
    yearId: string,
  ): Promise<AcademicDeleteResponseDto> {
    this.assertUuid(yearId, "Academic year");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const target = await this.lockAcademicYearForUpdate(tx, schoolId, yearId);
      if (target.isCurrent) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete the currently active academic year.",
        });
      }

      const [termCount, sectionCount, enrollmentCount] = await Promise.all([
        tx.term.count({ where: { schoolId, academicYearId: yearId, deletedAt: null } }),
        tx.section.count({ where: { schoolId, academicYearId: yearId, deletedAt: null } }),
        tx.enrollment.count({ where: { schoolId, academicYearId: yearId, deletedAt: null } }),
      ]);
      if (termCount > 0 || sectionCount > 0 || enrollmentCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message:
            "Cannot delete academic year while active terms, sections, or enrollments exist.",
        });
      }

      await tx.academicYear.update({
        where: { id: yearId },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ACADEMIC_YEAR_DELETE",
          resource: "ACADEMIC_YEAR",
          resourceId: yearId,
          payload: { id: yearId },
        },
      });

      return { deleted: true, id: yearId };
    });
  }

  // =========================================================
  // Terms
  // =========================================================

  async listTerms(schoolId: string, yearId: string): Promise<TermResponseDto[]> {
    this.assertUuid(yearId, "Academic year");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const year = await tx.academicYear.findFirst({
        where: { id: yearId, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!year) {
        throw new NotFoundException("Academic year not found");
      }
      const terms = await tx.term.findMany({
        where: { schoolId, academicYearId: yearId, deletedAt: null },
        orderBy: [{ sortOrder: "asc" }, { startDate: "asc" }, { id: "asc" }],
      });
      return terms.map((t) => this.formatTerm(t));
    });
  }

  async createTerm(
    schoolId: string,
    actorUserId: string,
    yearId: string,
    dto: CreateTermDto,
  ): Promise<TermResponseDto> {
    this.assertUuid(yearId, "Academic year");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const year = await this.lockAcademicYearForUpdate(tx, schoolId, yearId);
        const start = parseDateOnly(dto.startDate);
        const end = parseDateOnly(dto.endDate);

        if (start < year.startDate || end > year.endDate) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Term dates must fall within the parent academic year date range.",
          });
        }

        const overlapping = await tx.term.findFirst({
          where: {
            schoolId,
            academicYearId: yearId,
            deletedAt: null,
            startDate: { lte: end },
            endDate: { gte: start },
          },
          select: { id: true, name: true },
        });
        if (overlapping) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Term dates overlap with existing term '${overlapping.name}'.`,
          });
        }

        const created = await tx.term.create({
          data: {
            schoolId,
            academicYearId: yearId,
            name: dto.name,
            startDate: start,
            endDate: end,
            sortOrder: dto.sortOrder,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TERM_CREATE",
            resource: "TERM",
            resourceId: created.id,
            payload: {
              academicYearId: yearId,
              name: created.name,
              startDate: dto.startDate,
              endDate: dto.endDate,
              sortOrder: created.sortOrder,
            },
          },
        });

        return this.formatTerm(created);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A term with that name already exists in this academic year.",
        });
      }
      throw err;
    }
  }

  async updateTerm(
    schoolId: string,
    actorUserId: string,
    termId: string,
    dto: UpdateTermDto,
  ): Promise<TermResponseDto> {
    this.assertUuid(termId, "Term");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const existing = await tx.term.findFirst({
          where: { id: termId, schoolId, deletedAt: null },
        });
        if (!existing) {
          throw new NotFoundException("Term not found");
        }
        const year = await this.lockAcademicYearForUpdate(tx, schoolId, existing.academicYearId);

        const nextStart = dto.startDate ? parseDateOnly(dto.startDate) : existing.startDate;
        const nextEnd = dto.endDate ? parseDateOnly(dto.endDate) : existing.endDate;
        if (nextStart >= nextEnd) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "startDate must be strictly before endDate",
          });
        }
        if (nextStart < year.startDate || nextEnd > year.endDate) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Term dates must fall within the parent academic year date range.",
          });
        }

        const overlapping = await tx.term.findFirst({
          where: {
            schoolId,
            academicYearId: existing.academicYearId,
            deletedAt: null,
            id: { not: termId },
            startDate: { lte: nextEnd },
            endDate: { gte: nextStart },
          },
          select: { id: true, name: true },
        });
        if (overlapping) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Term dates overlap with existing term '${overlapping.name}'.`,
          });
        }

        const updated = await tx.term.update({
          where: { id: termId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.startDate !== undefined ? { startDate: nextStart } : {}),
            ...(dto.endDate !== undefined ? { endDate: nextEnd } : {}),
            ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TERM_UPDATE",
            resource: "TERM",
            resourceId: updated.id,
            payload: {
              academicYearId: updated.academicYearId,
              name: updated.name,
              startDate: toDateOnlyString(updated.startDate),
              endDate: toDateOnlyString(updated.endDate),
              sortOrder: updated.sortOrder,
            },
          },
        });

        return this.formatTerm(updated);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A term with that name already exists in this academic year.",
        });
      }
      throw err;
    }
  }

  async deleteTerm(
    schoolId: string,
    actorUserId: string,
    termId: string,
  ): Promise<AcademicDeleteResponseDto> {
    this.assertUuid(termId, "Term");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.term.findFirst({
        where: { id: termId, schoolId, deletedAt: null },
        select: { id: true, academicYearId: true },
      });
      if (!existing) {
        throw new NotFoundException("Term not found");
      }

      await tx.term.update({
        where: { id: termId },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TERM_DELETE",
          resource: "TERM",
          resourceId: termId,
          payload: { id: termId, academicYearId: existing.academicYearId },
        },
      });

      return { deleted: true, id: termId };
    });
  }

  // =========================================================
  // Classes
  // =========================================================

  async listClasses(
    schoolId: string,
    query: ListAcademicQueryDto,
  ): Promise<SchoolClassResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const classes = await tx.schoolClass.findMany({
        where: { schoolId, deletedAt: null },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      });
      return classes.map((c) => this.formatSchoolClass(c));
    });
  }

  async createClass(
    schoolId: string,
    actorUserId: string,
    dto: CreateSchoolClassDto,
  ): Promise<SchoolClassResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const created = await tx.schoolClass.create({
          data: {
            schoolId,
            name: dto.name,
            code: dto.code ?? null,
            sortOrder: dto.sortOrder,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "CLASS_CREATE",
            resource: "SCHOOL_CLASS",
            resourceId: created.id,
            payload: {
              name: created.name,
              code: created.code,
              sortOrder: created.sortOrder,
            },
          },
        });

        return this.formatSchoolClass(created);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A class with that name already exists.",
        });
      }
      throw err;
    }
  }

  async updateClass(
    schoolId: string,
    actorUserId: string,
    classId: string,
    dto: UpdateSchoolClassDto,
  ): Promise<SchoolClassResponseDto> {
    this.assertUuid(classId, "Class");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        await this.lockClassForUpdate(tx, schoolId, classId);
        const updated = await tx.schoolClass.update({
          where: { id: classId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.code !== undefined ? { code: dto.code } : {}),
            ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "CLASS_UPDATE",
            resource: "SCHOOL_CLASS",
            resourceId: updated.id,
            payload: {
              name: updated.name,
              code: updated.code,
              sortOrder: updated.sortOrder,
            },
          },
        });

        return this.formatSchoolClass(updated);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A class with that name already exists.",
        });
      }
      throw err;
    }
  }

  async deleteClass(
    schoolId: string,
    actorUserId: string,
    classId: string,
  ): Promise<AcademicDeleteResponseDto> {
    this.assertUuid(classId, "Class");
    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockClassForUpdate(tx, schoolId, classId);
      const [activeSectionCount, activeEnrollmentCount] = await Promise.all([
        tx.section.count({
          where: { schoolId, classId, deletedAt: null },
        }),
        tx.enrollment.count({
          where: {
            schoolId,
            deletedAt: null,
            section: { classId, deletedAt: null },
          },
        }),
      ]);
      if (activeSectionCount > 0 || activeEnrollmentCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete class while active sections or enrollments exist.",
        });
      }

      await tx.schoolClass.update({
        where: { id: classId },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "CLASS_DELETE",
          resource: "SCHOOL_CLASS",
          resourceId: classId,
          payload: { id: classId },
        },
      });

      return { deleted: true, id: classId };
    });
  }

  // =========================================================
  // Sections
  // =========================================================

  async listSections(schoolId: string, query: ListSectionsQueryDto): Promise<SectionResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const sections = await tx.section.findMany({
        where: {
          schoolId,
          deletedAt: null,
          ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
          ...(query.classId ? { classId: query.classId } : {}),
        },
        include: {
          academicYear: { select: { name: true } },
          schoolClass: { select: { name: true, sortOrder: true } },
          classTeacher: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              isActive: true,
              deletedAt: true,
              userRoles: {
                include: { role: { select: { slug: true, deletedAt: true } } },
              },
            },
          },
        },
        orderBy: [{ schoolClass: { sortOrder: "asc" } }, { name: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      });
      return sections.map((s) => this.formatSection(s));
    });
  }

  async createSection(
    schoolId: string,
    actorUserId: string,
    dto: CreateSectionDto,
  ): Promise<SectionResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        await this.lockAcademicYearForUpdate(tx, schoolId, dto.academicYearId);
        await this.lockClassForUpdate(tx, schoolId, dto.classId);
        if (dto.classTeacherUserId) {
          await this.assertValidTeacherInTenant(tx, schoolId, dto.classTeacherUserId);
        }

        const created = await tx.section.create({
          data: {
            schoolId,
            academicYearId: dto.academicYearId,
            classId: dto.classId,
            name: dto.name,
            capacity: dto.capacity ?? null,
            classTeacherUserId: dto.classTeacherUserId ?? null,
          },
          include: {
            academicYear: { select: { name: true } },
            schoolClass: { select: { name: true } },
            classTeacher: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                isActive: true,
                deletedAt: true,
                userRoles: {
                  include: { role: { select: { slug: true, deletedAt: true } } },
                },
              },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "SECTION_CREATE",
            resource: "SECTION",
            resourceId: created.id,
            payload: {
              academicYearId: created.academicYearId,
              classId: created.classId,
              name: created.name,
              capacity: created.capacity,
              classTeacherUserId: created.classTeacherUserId,
            },
          },
        });

        return this.formatSection(created);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A section with that name already exists for this class and academic year.",
        });
      }
      throw err;
    }
  }

  async updateSection(
    schoolId: string,
    actorUserId: string,
    sectionId: string,
    dto: UpdateSectionDto,
  ): Promise<SectionResponseDto> {
    this.assertUuid(sectionId, "Section");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        await this.lockSectionForUpdate(tx, schoolId, sectionId);
        const updated = await tx.section.update({
          where: { id: sectionId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
          },
          include: {
            academicYear: { select: { name: true } },
            schoolClass: { select: { name: true } },
            classTeacher: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                isActive: true,
                deletedAt: true,
                userRoles: {
                  include: { role: { select: { slug: true, deletedAt: true } } },
                },
              },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "SECTION_UPDATE",
            resource: "SECTION",
            resourceId: updated.id,
            payload: {
              academicYearId: updated.academicYearId,
              classId: updated.classId,
              name: updated.name,
              capacity: updated.capacity,
            },
          },
        });

        return this.formatSection(updated);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A section with that name already exists for this class and academic year.",
        });
      }
      throw err;
    }
  }

  async assignSectionTeacher(
    schoolId: string,
    actorUserId: string,
    sectionId: string,
    dto: AssignTeacherDto,
  ): Promise<SectionResponseDto> {
    this.assertUuid(sectionId, "Section");
    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockSectionForUpdate(tx, schoolId, sectionId);
      if (dto.teacherUserId) {
        await this.assertValidTeacherInTenant(tx, schoolId, dto.teacherUserId);
      }

      const updated = await tx.section.update({
        where: { id: sectionId },
        data: { classTeacherUserId: dto.teacherUserId },
        include: {
          academicYear: { select: { name: true } },
          schoolClass: { select: { name: true } },
          classTeacher: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              isActive: true,
              deletedAt: true,
              userRoles: {
                include: { role: { select: { slug: true, deletedAt: true } } },
              },
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "SECTION_TEACHER_ASSIGN",
          resource: "SECTION",
          resourceId: updated.id,
          payload: {
            academicYearId: updated.academicYearId,
            classId: updated.classId,
            classTeacherUserId: updated.classTeacherUserId,
          },
        },
      });

      return this.formatSection(updated);
    });
  }

  async deleteSection(
    schoolId: string,
    actorUserId: string,
    sectionId: string,
  ): Promise<AcademicDeleteResponseDto> {
    this.assertUuid(sectionId, "Section");
    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockSectionForUpdate(tx, schoolId, sectionId);
      const [activeSubjectLinks, activeEnrollments] = await Promise.all([
        tx.sectionSubject.count({
          where: { schoolId, sectionId, deletedAt: null },
        }),
        tx.enrollment.count({
          where: { schoolId, sectionId, deletedAt: null },
        }),
      ]);
      if (activeSubjectLinks > 0 || activeEnrollments > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete section while subject assignments or enrollments exist.",
        });
      }

      await tx.section.update({
        where: { id: sectionId },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "SECTION_DELETE",
          resource: "SECTION",
          resourceId: sectionId,
          payload: { id: sectionId },
        },
      });

      return { deleted: true, id: sectionId };
    });
  }

  // =========================================================
  // Subjects & Section-Subjects
  // =========================================================

  async listSubjects(schoolId: string, query: ListAcademicQueryDto): Promise<SubjectResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const subjects = await tx.subject.findMany({
        where: { schoolId, deletedAt: null },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      });
      return subjects.map((s) => this.formatSubject(s));
    });
  }

  async createSubject(
    schoolId: string,
    actorUserId: string,
    dto: CreateSubjectDto,
  ): Promise<SubjectResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const created = await tx.subject.create({
          data: {
            schoolId,
            name: dto.name,
            code: dto.code,
            isElective: dto.isElective,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "SUBJECT_CREATE",
            resource: "SUBJECT",
            resourceId: created.id,
            payload: {
              name: created.name,
              code: created.code,
              isElective: created.isElective,
            },
          },
        });

        return this.formatSubject(created);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A subject with that code already exists.",
        });
      }
      throw err;
    }
  }

  async updateSubject(
    schoolId: string,
    actorUserId: string,
    subjectId: string,
    dto: UpdateSubjectDto,
  ): Promise<SubjectResponseDto> {
    this.assertUuid(subjectId, "Subject");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        await this.lockSubjectForUpdate(tx, schoolId, subjectId);
        const updated = await tx.subject.update({
          where: { id: subjectId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.code !== undefined ? { code: dto.code } : {}),
            ...(dto.isElective !== undefined ? { isElective: dto.isElective } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "SUBJECT_UPDATE",
            resource: "SUBJECT",
            resourceId: updated.id,
            payload: {
              name: updated.name,
              code: updated.code,
              isElective: updated.isElective,
            },
          },
        });

        return this.formatSubject(updated);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "A subject with that code already exists.",
        });
      }
      throw err;
    }
  }

  async deleteSubject(
    schoolId: string,
    actorUserId: string,
    subjectId: string,
  ): Promise<AcademicDeleteResponseDto> {
    this.assertUuid(subjectId, "Subject");
    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockSubjectForUpdate(tx, schoolId, subjectId);
      const activeLinks = await tx.sectionSubject.count({
        where: { schoolId, subjectId, deletedAt: null },
      });
      if (activeLinks > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete subject while it is linked to active sections.",
        });
      }

      await tx.subject.update({
        where: { id: subjectId },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "SUBJECT_DELETE",
          resource: "SUBJECT",
          resourceId: subjectId,
          payload: { id: subjectId },
        },
      });

      return { deleted: true, id: subjectId };
    });
  }

  async listSectionSubjects(
    schoolId: string,
    sectionId: string,
  ): Promise<SectionSubjectResponseDto[]> {
    this.assertUuid(sectionId, "Section");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const section = await tx.section.findFirst({
        where: { id: sectionId, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!section) {
        throw new NotFoundException("Section not found");
      }

      const links = await tx.sectionSubject.findMany({
        where: { schoolId, sectionId, deletedAt: null },
        include: {
          subject: { select: { name: true, code: true, isElective: true } },
          teacher: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              isActive: true,
              deletedAt: true,
              userRoles: {
                include: { role: { select: { slug: true, deletedAt: true } } },
              },
            },
          },
        },
        orderBy: [{ subject: { name: "asc" } }, { id: "asc" }],
      });

      return links.map((l) => this.formatSectionSubject(l));
    });
  }

  async createSectionSubject(
    schoolId: string,
    actorUserId: string,
    sectionId: string,
    dto: CreateSectionSubjectDto,
  ): Promise<SectionSubjectResponseDto> {
    this.assertUuid(sectionId, "Section");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        await this.lockSectionForUpdate(tx, schoolId, sectionId);
        await this.lockSubjectForUpdate(tx, schoolId, dto.subjectId);
        if (dto.teacherUserId) {
          await this.assertValidTeacherInTenant(tx, schoolId, dto.teacherUserId);
        }

        const created = await tx.sectionSubject.create({
          data: {
            schoolId,
            sectionId,
            subjectId: dto.subjectId,
            teacherUserId: dto.teacherUserId ?? null,
          },
          include: {
            subject: { select: { name: true, code: true, isElective: true } },
            teacher: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                isActive: true,
                deletedAt: true,
                userRoles: {
                  include: { role: { select: { slug: true, deletedAt: true } } },
                },
              },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "SECTION_SUBJECT_CREATE",
            resource: "SECTION_SUBJECT",
            resourceId: created.id,
            payload: {
              sectionId: created.sectionId,
              subjectId: created.subjectId,
              teacherUserId: created.teacherUserId,
            },
          },
        });

        return this.formatSectionSubject(created);
      });
    } catch (err) {
      if (isPrismaUniqueError(err)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "This subject is already assigned to the section.",
        });
      }
      throw err;
    }
  }

  async assignSectionSubjectTeacher(
    schoolId: string,
    actorUserId: string,
    sectionSubjectId: string,
    dto: AssignTeacherDto,
  ): Promise<SectionSubjectResponseDto> {
    this.assertUuid(sectionSubjectId, "Section subject assignment");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.sectionSubject.findFirst({
        where: { id: sectionSubjectId, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException("Section subject assignment not found");
      }

      if (dto.teacherUserId) {
        await this.assertValidTeacherInTenant(tx, schoolId, dto.teacherUserId);
      }

      const updated = await tx.sectionSubject.update({
        where: { id: sectionSubjectId },
        data: { teacherUserId: dto.teacherUserId },
        include: {
          subject: { select: { name: true, code: true, isElective: true } },
          teacher: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              isActive: true,
              deletedAt: true,
              userRoles: {
                include: { role: { select: { slug: true, deletedAt: true } } },
              },
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "SECTION_SUBJECT_TEACHER_ASSIGN",
          resource: "SECTION_SUBJECT",
          resourceId: updated.id,
          payload: {
            sectionId: updated.sectionId,
            subjectId: updated.subjectId,
            teacherUserId: updated.teacherUserId,
          },
        },
      });

      return this.formatSectionSubject(updated);
    });
  }

  async deleteSectionSubject(
    schoolId: string,
    actorUserId: string,
    sectionSubjectId: string,
  ): Promise<AcademicDeleteResponseDto> {
    this.assertUuid(sectionSubjectId, "Section subject assignment");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.sectionSubject.findFirst({
        where: { id: sectionSubjectId, schoolId, deletedAt: null },
        select: { id: true, sectionId: true, subjectId: true },
      });
      if (!existing) {
        throw new NotFoundException("Section subject assignment not found");
      }

      await tx.sectionSubject.update({
        where: { id: sectionSubjectId },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "SECTION_SUBJECT_DELETE",
          resource: "SECTION_SUBJECT",
          resourceId: sectionSubjectId,
          payload: {
            id: sectionSubjectId,
            sectionId: existing.sectionId,
            subjectId: existing.subjectId,
          },
        },
      });

      return { deleted: true, id: sectionSubjectId };
    });
  }

  async listTeachers(schoolId: string): Promise<TeacherOptionDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const users = await tx.user.findMany({
        where: {
          schoolId,
          deletedAt: null,
          isActive: true,
          userRoles: {
            some: {
              role: {
                slug: "teacher",
                deletedAt: null,
              },
            },
          },
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }, { id: "asc" }],
      });
      return users;
    });
  }
}
