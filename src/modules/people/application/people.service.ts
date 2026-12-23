import crypto from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { RedisService } from "../../../infra/redis/redis.service";
import {
  MAX_STUDENT_PHOTO_BYTES,
  PHOTO_READ_TTL_SECONDS,
  PHOTO_UPLOAD_TTL_SECONDS,
  S3StorageService,
} from "../../../infra/storage/s3-storage.service";
import { RoleService } from "../../identity/application/role.service";
import {
  ConfirmPhotoUploadDto,
  CreateEnrollmentDto,
  CreateGuardianDto,
  CreatePhotoUploadUrlDto,
  CreateStaffDto,
  CreateStudentDto,
  EnrollmentResponseDto,
  EnrollmentStatus,
  GuardianListResponseDto,
  GuardianResponseDto,
  LinkGuardianDto,
  ListGuardiansQueryDto,
  ListStaffQueryDto,
  ListStudentsQueryDto,
  ParentConnectionRequestItemDto,
  ParentConnectionSubmitResponseDto,
  PeopleDeleteResponseDto,
  PhotoConfirmResponseDto,
  PhotoReadUrlResponseDto,
  PhotoUploadPostResponseDto,
  ReviewParentConnectionRequestDto,
  StaffListResponseDto,
  StaffResponseDto,
  StudentDetailResponseDto,
  StudentGuardianLinkResponseDto,
  StudentListResponseDto,
  StudentResponseDto,
  StudentStatus,
  StudentStatusTransitionDto,
  SubmitParentConnectionRequestDto,
  TransferSectionDto,
  UpdateGuardianDto,
  UpdateStaffDto,
  UpdateStudentDto,
} from "../dto/people.dto";
import { PhotoQueueService } from "../infra/photo-worker.processor";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNRESTRICTED_STUDENT_READER_ROLES = new Set([
  "principal",
  "accountant",
  "receptionist",
  "exam_coordinator",
]);
const SCOPED_STUDENT_ROLES = new Set(["teacher", "student", "parent"]);

const ALLOWED_STUDENT_TRANSITIONS: Record<StudentStatus, StudentStatus[]> = {
  applied: ["active", "withdrawn"],
  active: ["transferred", "graduated", "withdrawn"],
  transferred: ["active"],
  withdrawn: ["active"],
  graduated: [],
};

const NON_ENUMERATING_CONNECTION_MESSAGE =
  "Your connection request has been submitted for school staff review.";

export interface PeopleActorContext {
  userId: string;
  roles: string[];
  permissions: string[];
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function formatAdmissionNumber(year: number, seq: bigint | number): string {
  return `${year}/${String(seq).padStart(4, "0")}`;
}

@Injectable()
export class PeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: S3StorageService,
    private readonly photoQueue: PhotoQueueService,
    private readonly roleService: RoleService,
    private readonly redis: RedisService,
  ) {}

  async resolveActorContext(schoolId: string, userId: string): Promise<PeopleActorContext> {
    const { permissions, roles } = await this.roleService.getEffectivePermissionsForMe(
      schoolId,
      userId,
    );
    return { userId, roles, permissions };
  }

  private assertUuid(id: string, label: string): void {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `${label} not found.`,
      });
    }
  }

  private hasUnrestrictedStudentRead(actor: PeopleActorContext): boolean {
    if (actor.roles.some((r) => UNRESTRICTED_STUDENT_READER_ROLES.has(r))) {
      return true;
    }
    // Custom roles that do not carry teacher/student/parent scoped roles also read school-wide.
    return !actor.roles.some((r) => SCOPED_STUDENT_ROLES.has(r));
  }

  private isParentOnlyActor(actor: PeopleActorContext): boolean {
    return (
      !this.hasUnrestrictedStudentRead(actor) &&
      actor.roles.includes("parent") &&
      !actor.roles.includes("teacher")
    );
  }

  private async buildStudentScopeWhere(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actor: PeopleActorContext,
    academicYearId?: string,
  ): Promise<Prisma.StudentWhereInput> {
    if (this.hasUnrestrictedStudentRead(actor)) {
      return {};
    }

    const orClauses: Prisma.StudentWhereInput[] = [];

    if (actor.roles.includes("student")) {
      orClauses.push({ userId: actor.userId });
    }

    if (actor.roles.includes("parent")) {
      orClauses.push({
        studentGuardians: {
          some: {
            schoolId,
            deletedAt: null,
            hasPortalAccess: true,
            guardian: {
              schoolId,
              deletedAt: null,
              userId: actor.userId,
            },
          },
        },
      });
    }

    if (actor.roles.includes("teacher")) {
      let targetYearId = academicYearId;
      if (!targetYearId) {
        const currentYear = await tx.academicYear.findFirst({
          where: { schoolId, isCurrent: true, deletedAt: null },
          select: { id: true },
        });
        targetYearId = currentYear?.id;
      }

      if (targetYearId) {
        const sections = await tx.section.findMany({
          where: {
            schoolId,
            academicYearId: targetYearId,
            deletedAt: null,
            OR: [
              { classTeacherUserId: actor.userId },
              {
                sectionSubjects: {
                  some: {
                    schoolId,
                    deletedAt: null,
                    teacherUserId: actor.userId,
                  },
                },
              },
            ],
          },
          select: { id: true },
        });

        const sectionIds = sections.map((s) => s.id);
        if (sectionIds.length > 0) {
          orClauses.push({
            enrollments: {
              some: {
                schoolId,
                academicYearId: targetYearId,
                sectionId: { in: sectionIds },
                status: "active",
                deletedAt: null,
              },
            },
          });
        }
      }
    }

    if (orClauses.length === 0) {
      // No matching scope -> match nothing
      return { id: "00000000-0000-0000-0000-000000000000" };
    }
    return { OR: orClauses };
  }

  private mapStaff(
    row: {
      id: string;
      userId: string | null;
      firstName: string;
      lastName: string;
      employeeCode: string | null;
      designation: string;
      department: string | null;
      isActive: boolean;
      employmentType: string | null;
      joiningDate: Date | null;
      qualifications: Prisma.JsonValue | null;
      notes: string | null;
      createdAt: Date;
      updatedAt: Date;
    },
    includeSensitiveDetails: boolean,
  ): StaffResponseDto {
    return {
      id: row.id,
      userId: row.userId,
      firstName: row.firstName,
      lastName: row.lastName,
      employeeCode: row.employeeCode,
      designation: row.designation,
      department: row.department,
      isActive: row.isActive,
      employmentType: includeSensitiveDetails ? row.employmentType : null,
      joiningDate: includeSensitiveDetails && row.joiningDate ? toIsoDate(row.joiningDate) : null,
      qualifications: includeSensitiveDetails
        ? (row.qualifications as StaffResponseDto["qualifications"])
        : null,
      notes: includeSensitiveDetails ? row.notes : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private mapEnrollment(row: {
    id: string;
    studentId: string;
    academicYearId: string;
    academicYear: { name: string };
    sectionId: string;
    section: { name: string; schoolClass: { name: string } };
    rollNumber: number | null;
    status: string;
    enrolledAt: Date;
    endedAt: Date | null;
  }): EnrollmentResponseDto {
    return {
      id: row.id,
      studentId: row.studentId,
      academicYearId: row.academicYearId,
      academicYearName: row.academicYear.name,
      sectionId: row.sectionId,
      sectionDisplayName: `${row.section.schoolClass.name}-${row.section.name}`,
      rollNumber: row.rollNumber,
      status: row.status as EnrollmentStatus,
      enrolledAt: row.enrolledAt.toISOString(),
      endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    };
  }

  private mapStudent(row: {
    id: string;
    userId: string | null;
    admissionNumber: string;
    firstName: string;
    lastName: string;
    dateOfBirth: Date;
    gender: string;
    status: string;
    photoStatus: string;
    createdAt: Date;
    updatedAt: Date;
    enrollments?: Array<{
      id: string;
      studentId: string;
      academicYearId: string;
      academicYear: { name: string };
      sectionId: string;
      section: { name: string; schoolClass: { name: string } };
      rollNumber: number | null;
      status: string;
      enrolledAt: Date;
      endedAt: Date | null;
    }>;
  }): StudentResponseDto {
    const activeEnrollment = row.enrollments?.find((e) => e.status === "active") ?? null;
    return {
      id: row.id,
      userId: row.userId,
      admissionNumber: row.admissionNumber,
      firstName: row.firstName,
      lastName: row.lastName,
      dateOfBirth: toIsoDate(row.dateOfBirth),
      gender: row.gender,
      status: row.status as StudentStatus,
      photoStatus: row.photoStatus,
      currentEnrollment: activeEnrollment ? this.mapEnrollment(activeEnrollment) : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private mapGuardian(row: {
    id: string;
    userId: string | null;
    firstName: string;
    lastName: string;
    phone: string;
    email: string | null;
    address: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): GuardianResponseDto {
    return {
      id: row.id,
      userId: row.userId,
      firstName: row.firstName,
      lastName: row.lastName,
      phone: row.phone,
      email: row.email,
      address: row.address,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  // ─── Staff ────────────────────────────────────────────────────────────────

  async listStaff(
    schoolId: string,
    actor: PeopleActorContext,
    query: ListStaffQueryDto,
  ): Promise<StaffListResponseDto> {
    const includeSensitive = actor.permissions.includes("people.staff.write");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const where: Prisma.StaffProfileWhereInput = { schoolId, deletedAt: null };
      if (query.department) {
        where.department = query.department;
      }
      if (query.search) {
        const escaped = escapeLikePattern(query.search);
        where.OR = [
          { firstName: { contains: escaped, mode: "insensitive" } },
          { lastName: { contains: escaped, mode: "insensitive" } },
          { designation: { contains: escaped, mode: "insensitive" } },
          { employeeCode: { contains: escaped, mode: "insensitive" } },
        ];
      }

      const [total, rows] = await Promise.all([
        tx.staffProfile.count({ where }),
        tx.staffProfile.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
      ]);

      return {
        items: rows.map((r) => this.mapStaff(r, includeSensitive)),
        total,
        page: query.page,
        limit: query.limit,
      };
    });
  }

  async getStaff(
    schoolId: string,
    actor: PeopleActorContext,
    staffId: string,
  ): Promise<StaffResponseDto> {
    this.assertUuid(staffId, "Staff profile");
    const includeSensitive = actor.permissions.includes("people.staff.write");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const row = await tx.staffProfile.findFirst({
        where: { id: staffId, schoolId, deletedAt: null },
      });
      if (!row) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Staff profile not found.",
        });
      }
      return this.mapStaff(row, includeSensitive);
    });
  }

  async createStaff(
    schoolId: string,
    actorUserId: string,
    dto: CreateStaffDto,
  ): Promise<StaffResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      if (dto.userId) {
        const user = await tx.user.findFirst({
          where: { id: dto.userId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!user) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "Linked user does not belong to this school.",
          });
        }
      }

      try {
        const created = await tx.staffProfile.create({
          data: {
            schoolId,
            userId: dto.userId ?? null,
            firstName: dto.firstName,
            lastName: dto.lastName,
            employeeCode: dto.employeeCode ?? null,
            designation: dto.designation,
            department: dto.department ?? null,
            employmentType: dto.employmentType ?? null,
            joiningDate: dto.joiningDate ? new Date(`${dto.joiningDate}T00:00:00.000Z`) : null,
            qualifications: dto.qualifications ?? Prisma.JsonNull,
            notes: dto.notes ?? null,
            isActive: dto.isActive ?? true,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "STAFF_CREATE",
            resource: "STAFF_PROFILE",
            resourceId: created.id,
            payload: { changedFields: Object.keys(dto) },
          },
        });

        return this.mapStaff(created, true);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "A staff profile with this user or employee code already exists.",
          });
        }
        throw err;
      }
    });
  }

  async updateStaff(
    schoolId: string,
    actorUserId: string,
    staffId: string,
    dto: UpdateStaffDto,
  ): Promise<StaffResponseDto> {
    this.assertUuid(staffId, "Staff profile");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.staffProfile.findFirst({
        where: { id: staffId, schoolId, deletedAt: null },
      });
      if (!existing) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Staff profile not found.",
        });
      }

      if (dto.userId) {
        const user = await tx.user.findFirst({
          where: { id: dto.userId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!user) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "Linked user does not belong to this school.",
          });
        }
      }

      try {
        const updated = await tx.staffProfile.update({
          where: { id: staffId },
          data: {
            ...(dto.userId !== undefined ? { userId: dto.userId } : {}),
            ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
            ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
            ...(dto.employeeCode !== undefined ? { employeeCode: dto.employeeCode } : {}),
            ...(dto.designation !== undefined ? { designation: dto.designation } : {}),
            ...(dto.department !== undefined ? { department: dto.department } : {}),
            ...(dto.employmentType !== undefined ? { employmentType: dto.employmentType } : {}),
            ...(dto.joiningDate !== undefined
              ? {
                  joiningDate: dto.joiningDate
                    ? new Date(`${dto.joiningDate}T00:00:00.000Z`)
                    : null,
                }
              : {}),
            ...(dto.qualifications !== undefined
              ? { qualifications: dto.qualifications ?? Prisma.JsonNull }
              : {}),
            ...(dto.notes !== undefined ? { notes: dto.notes } : {}),
            ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "STAFF_UPDATE",
            resource: "STAFF_PROFILE",
            resourceId: staffId,
            payload: { changedFields: Object.keys(dto) },
          },
        });

        return this.mapStaff(updated, true);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "A staff profile with this user or employee code already exists.",
          });
        }
        throw err;
      }
    });
  }

  async deleteStaff(
    schoolId: string,
    actorUserId: string,
    staffId: string,
  ): Promise<PeopleDeleteResponseDto> {
    this.assertUuid(staffId, "Staff profile");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.staffProfile.findFirst({
        where: { id: staffId, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Staff profile not found.",
        });
      }

      await tx.staffProfile.update({
        where: { id: staffId },
        data: { deletedAt: new Date(), isActive: false },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "STAFF_DELETE",
          resource: "STAFF_PROFILE",
          resourceId: staffId,
          payload: { changedFields: ["deletedAt"] },
        },
      });

      return { deleted: true };
    });
  }

  // ─── Students & Enrollments ───────────────────────────────────────────────

  async listStudents(
    schoolId: string,
    actor: PeopleActorContext,
    query: ListStudentsQueryDto,
  ): Promise<StudentListResponseDto> {
    if (this.isParentOnlyActor(actor) && query.search) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message: "Parents cannot search the student directory.",
      });
    }

    return this.prisma.withTenant(schoolId, async (tx) => {
      const scopeWhere = await this.buildStudentScopeWhere(
        tx,
        schoolId,
        actor,
        query.academicYearId,
      );

      const andClauses: Prisma.StudentWhereInput[] = [{ schoolId, deletedAt: null }, scopeWhere];

      if (query.status) {
        andClauses.push({ status: query.status });
      }
      if (query.sectionId || query.academicYearId) {
        andClauses.push({
          enrollments: {
            some: {
              schoolId,
              deletedAt: null,
              status: "active",
              ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
              ...(query.sectionId ? { sectionId: query.sectionId } : {}),
            },
          },
        });
      }
      if (query.search) {
        const escaped = escapeLikePattern(query.search);
        andClauses.push({
          OR: [
            { firstName: { contains: escaped, mode: "insensitive" } },
            { lastName: { contains: escaped, mode: "insensitive" } },
            { admissionNumber: { contains: escaped, mode: "insensitive" } },
          ],
        });
      }

      const where: Prisma.StudentWhereInput = { AND: andClauses };
      const [total, rows] = await Promise.all([
        tx.student.count({ where }),
        tx.student.findMany({
          where,
          include: {
            enrollments: {
              where: { schoolId, deletedAt: null, status: "active" },
              include: {
                academicYear: { select: { name: true } },
                section: { select: { name: true, schoolClass: { select: { name: true } } } },
              },
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
      ]);

      return {
        items: rows.map((r) => this.mapStudent(r)),
        total,
        page: query.page,
        limit: query.limit,
      };
    });
  }

  private async findScopedStudentOrThrow(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actor: PeopleActorContext,
    studentId: string,
  ) {
    const scopeWhere = await this.buildStudentScopeWhere(tx, schoolId, actor);
    const student = await tx.student.findFirst({
      where: {
        AND: [{ id: studentId, schoolId, deletedAt: null }, scopeWhere],
      },
      include: {
        enrollments: {
          where: { schoolId, deletedAt: null },
          include: {
            academicYear: { select: { name: true } },
            section: { select: { name: true, schoolClass: { select: { name: true } } } },
          },
          orderBy: { enrolledAt: "desc" },
        },
        studentGuardians: {
          where: { schoolId, deletedAt: null },
          include: { guardian: true },
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        },
      },
    });
    if (!student) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Student not found.",
      });
    }
    return student;
  }

  async getStudent(
    schoolId: string,
    actor: PeopleActorContext,
    studentId: string,
  ): Promise<StudentDetailResponseDto> {
    this.assertUuid(studentId, "Student");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const row = await this.findScopedStudentOrThrow(tx, schoolId, actor, studentId);
      const base = this.mapStudent(row);
      const isParentOnlyView =
        !actor.permissions.includes("people.student.write") && actor.roles.includes("parent");
      return {
        ...base,
        guardians: row.studentGuardians.map((sg) => {
          const hideContact = isParentOnlyView && sg.guardian.userId !== actor.userId;
          return {
            id: sg.id,
            guardianId: sg.guardianId,
            firstName: sg.guardian.firstName,
            lastName: sg.guardian.lastName,
            phone: hideContact ? null : sg.guardian.phone,
            email: hideContact ? null : sg.guardian.email,
            relationship: sg.relationship,
            isPrimary: sg.isPrimary,
            hasPortalAccess: sg.hasPortalAccess,
          };
        }),
        enrollments: row.enrollments.map((e) => this.mapEnrollment(e)),
      };
    });
  }

  private async allocateAdmissionNumber(
    tx: Prisma.TransactionClient,
    schoolId: string,
    academicYearId: string,
    yearPrefix: number,
  ): Promise<string> {
    // Advance past any previously imported custom admission numbers matching YYYY/NNNN
    while (true) {
      const rows = await tx.$queryRaw<Array<{ current_value: bigint }>>`
        INSERT INTO "counters" ("school_id", "academic_year_id", "sequence_name", "current_value", "updated_at")
        VALUES (${schoolId}::uuid, ${academicYearId}::uuid, 'student_admission', 1, CURRENT_TIMESTAMP(3))
        ON CONFLICT ("school_id", "sequence_name", (COALESCE("academic_year_id", '00000000-0000-0000-0000-000000000000'::uuid)))
        DO UPDATE SET
          "current_value" = "counters"."current_value" + 1,
          "updated_at" = CURRENT_TIMESTAMP(3)
        RETURNING "current_value"
      `;
      const seq = rows[0]?.current_value ?? 1n;
      const candidate = formatAdmissionNumber(yearPrefix, seq);
      const existing = await tx.student.findFirst({
        where: { schoolId, admissionNumber: candidate },
        select: { id: true },
      });
      if (!existing) {
        return candidate;
      }
    }
  }

  async createStudent(
    schoolId: string,
    actorUserId: string,
    dto: CreateStudentDto,
  ): Promise<StudentDetailResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const [academicYear, section] = await Promise.all([
        tx.academicYear.findFirst({
          where: { id: dto.academicYearId, schoolId, deletedAt: null },
        }),
        tx.section.findFirst({
          where: {
            id: dto.sectionId,
            schoolId,
            academicYearId: dto.academicYearId,
            deletedAt: null,
          },
          include: { schoolClass: { select: { name: true } } },
        }),
      ]);

      if (!academicYear) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "Academic year not found in this school.",
        });
      }
      if (!section) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "Section not found in the selected academic year.",
        });
      }

      if (dto.userId) {
        const user = await tx.user.findFirst({
          where: { id: dto.userId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!user) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "Linked user does not belong to this school.",
          });
        }
      }

      const admissionNumber = await this.allocateAdmissionNumber(
        tx,
        schoolId,
        academicYear.id,
        academicYear.startDate.getUTCFullYear(),
      );

      try {
        const student = await tx.student.create({
          data: {
            schoolId,
            userId: dto.userId ?? null,
            admissionNumber,
            firstName: dto.firstName,
            lastName: dto.lastName,
            dateOfBirth: new Date(`${dto.dateOfBirth}T00:00:00.000Z`),
            gender: dto.gender,
            status: dto.status ?? "active",
          },
        });

        const guardian = await tx.guardian.create({
          data: {
            schoolId,
            firstName: dto.guardian.firstName,
            lastName: dto.guardian.lastName,
            phone: dto.guardian.phone,
            email: dto.guardian.email ?? null,
            address: dto.guardian.address ?? null,
          },
        });

        const link = await tx.studentGuardian.create({
          data: {
            schoolId,
            studentId: student.id,
            guardianId: guardian.id,
            relationship: dto.guardian.relationship,
            isPrimary: dto.guardian.isPrimary ?? true,
            hasPortalAccess: true,
          },
        });

        const enrollment = await tx.enrollment.create({
          data: {
            schoolId,
            studentId: student.id,
            academicYearId: academicYear.id,
            sectionId: section.id,
            rollNumber: dto.rollNumber ?? null,
            status: "active",
          },
          include: {
            academicYear: { select: { name: true } },
            section: { select: { name: true, schoolClass: { select: { name: true } } } },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "STUDENT_CREATE",
            resource: "STUDENT",
            resourceId: student.id,
            payload: {
              changedFields: [
                "firstName",
                "lastName",
                "dateOfBirth",
                "gender",
                "guardian",
                "enrollment",
              ],
            },
          },
        });

        const mappedEnrollment = this.mapEnrollment(enrollment);
        return {
          ...this.mapStudent({ ...student, enrollments: [enrollment] }),
          guardians: [
            {
              id: link.id,
              guardianId: guardian.id,
              firstName: guardian.firstName,
              lastName: guardian.lastName,
              phone: guardian.phone,
              email: guardian.email,
              relationship: link.relationship,
              isPrimary: link.isPrimary,
              hasPortalAccess: link.hasPortalAccess,
            },
          ],
          enrollments: [mappedEnrollment],
        };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Duplicate student user link or section roll number.",
          });
        }
        throw err;
      }
    });
  }

  async updateStudent(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: UpdateStudentDto,
  ): Promise<StudentResponseDto> {
    this.assertUuid(studentId, "Student");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.student.findFirst({
        where: { id: studentId, schoolId, deletedAt: null },
      });
      if (!existing) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Student not found.",
        });
      }

      if (dto.userId) {
        const user = await tx.user.findFirst({
          where: { id: dto.userId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!user) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "Linked user does not belong to this school.",
          });
        }
      }

      try {
        const updated = await tx.student.update({
          where: { id: studentId },
          data: {
            ...(dto.userId !== undefined ? { userId: dto.userId } : {}),
            ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
            ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
            ...(dto.dateOfBirth !== undefined
              ? { dateOfBirth: new Date(`${dto.dateOfBirth}T00:00:00.000Z`) }
              : {}),
            ...(dto.gender !== undefined ? { gender: dto.gender } : {}),
          },
          include: {
            enrollments: {
              where: { schoolId, deletedAt: null, status: "active" },
              include: {
                academicYear: { select: { name: true } },
                section: { select: { name: true, schoolClass: { select: { name: true } } } },
              },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "STUDENT_UPDATE",
            resource: "STUDENT",
            resourceId: studentId,
            payload: { changedFields: Object.keys(dto) },
          },
        });

        return this.mapStudent(updated);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "User is already linked to another student.",
          });
        }
        throw err;
      }
    });
  }

  async transitionStudentStatus(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: StudentStatusTransitionDto,
  ): Promise<StudentResponseDto> {
    this.assertUuid(studentId, "Student");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.student.findFirst({
        where: { id: studentId, schoolId, deletedAt: null },
      });
      if (!existing) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Student not found.",
        });
      }

      const currentStatus = existing.status as StudentStatus;
      const allowed = ALLOWED_STUDENT_TRANSITIONS[currentStatus] ?? [];
      if (!allowed.includes(dto.status)) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: `Cannot transition student status from ${currentStatus} to ${dto.status}.`,
        });
      }

      const now = new Date();
      if (
        dto.status === "transferred" ||
        dto.status === "graduated" ||
        dto.status === "withdrawn"
      ) {
        await tx.enrollment.updateMany({
          where: { schoolId, studentId, status: "active", deletedAt: null },
          data: { status: dto.status, endedAt: now },
        });
      }

      const updated = await tx.student.update({
        where: { id: studentId },
        data: { status: dto.status },
        include: {
          enrollments: {
            where: { schoolId, deletedAt: null, status: "active" },
            include: {
              academicYear: { select: { name: true } },
              section: { select: { name: true, schoolClass: { select: { name: true } } } },
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "STUDENT_STATUS_TRANSITION",
          resource: "STUDENT",
          resourceId: studentId,
          payload: { changedFields: ["status"], fromStatus: currentStatus, toStatus: dto.status },
        },
      });

      return this.mapStudent(updated);
    });
  }

  async createEnrollment(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: CreateEnrollmentDto,
  ): Promise<EnrollmentResponseDto> {
    this.assertUuid(studentId, "Student");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const [student, section] = await Promise.all([
        tx.student.findFirst({ where: { id: studentId, schoolId, deletedAt: null } }),
        tx.section.findFirst({
          where: {
            id: dto.sectionId,
            schoolId,
            academicYearId: dto.academicYearId,
            deletedAt: null,
          },
        }),
      ]);
      if (!student) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Student not found." });
      }
      if (!section) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "Section not found in the selected academic year.",
        });
      }

      try {
        const created = await tx.enrollment.create({
          data: {
            schoolId,
            studentId,
            academicYearId: dto.academicYearId,
            sectionId: dto.sectionId,
            rollNumber: dto.rollNumber ?? null,
            status: "active",
          },
          include: {
            academicYear: { select: { name: true } },
            section: { select: { name: true, schoolClass: { select: { name: true } } } },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ENROLLMENT_CREATE",
            resource: "ENROLLMENT",
            resourceId: created.id,
            payload: {
              studentId,
              academicYearId: dto.academicYearId,
              sectionId: dto.sectionId,
            },
          },
        });

        return this.mapEnrollment(created);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message:
              "Student already has an active enrollment for this year or roll number is already taken in this section.",
          });
        }
        throw err;
      }
    });
  }

  async transferEnrollmentSection(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: TransferSectionDto,
  ): Promise<EnrollmentResponseDto> {
    this.assertUuid(studentId, "Student");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const [student, currentEnrollment, targetSection] = await Promise.all([
        tx.student.findFirst({ where: { id: studentId, schoolId, deletedAt: null } }),
        tx.enrollment.findFirst({
          where: {
            schoolId,
            studentId,
            academicYearId: dto.academicYearId,
            status: "active",
            deletedAt: null,
          },
        }),
        tx.section.findFirst({
          where: {
            id: dto.toSectionId,
            schoolId,
            academicYearId: dto.academicYearId,
            deletedAt: null,
          },
        }),
      ]);

      if (!student) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Student not found." });
      }
      if (!currentEnrollment) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "No active enrollment found for the selected academic year.",
        });
      }
      if (!targetSection) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "Target section not found in the selected academic year.",
        });
      }
      if (currentEnrollment.sectionId === dto.toSectionId) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "Student is already enrolled in the target section.",
        });
      }

      const now = new Date();
      await tx.enrollment.update({
        where: { id: currentEnrollment.id },
        data: { status: "reassigned", endedAt: now },
      });

      try {
        const nextEnrollment = await tx.enrollment.create({
          data: {
            schoolId,
            studentId,
            academicYearId: dto.academicYearId,
            sectionId: dto.toSectionId,
            rollNumber: dto.rollNumber ?? null,
            status: "active",
            enrolledAt: now,
          },
          include: {
            academicYear: { select: { name: true } },
            section: { select: { name: true, schoolClass: { select: { name: true } } } },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ENROLLMENT_SECTION_TRANSFER",
            resource: "ENROLLMENT",
            resourceId: nextEnrollment.id,
            payload: {
              studentId,
              academicYearId: dto.academicYearId,
              fromSectionId: currentEnrollment.sectionId,
              toSectionId: dto.toSectionId,
            },
          },
        });

        return this.mapEnrollment(nextEnrollment);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Roll number is already assigned in the target section.",
          });
        }
        throw err;
      }
    });
  }

  // ─── Guardians & Links ────────────────────────────────────────────────────

  async listGuardians(
    schoolId: string,
    query: ListGuardiansQueryDto,
  ): Promise<GuardianListResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const where: Prisma.GuardianWhereInput = { schoolId, deletedAt: null };
      if (query.search) {
        const escaped = escapeLikePattern(query.search);
        where.OR = [
          { firstName: { contains: escaped, mode: "insensitive" } },
          { lastName: { contains: escaped, mode: "insensitive" } },
          { phone: { contains: escaped, mode: "insensitive" } },
        ];
      }

      const [total, rows] = await Promise.all([
        tx.guardian.count({ where }),
        tx.guardian.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
      ]);

      return {
        items: rows.map((r) => this.mapGuardian(r)),
        total,
        page: query.page,
        limit: query.limit,
      };
    });
  }

  async createGuardian(
    schoolId: string,
    actorUserId: string,
    dto: CreateGuardianDto,
  ): Promise<GuardianResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      if (dto.userId) {
        const user = await tx.user.findFirst({
          where: { id: dto.userId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!user) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "Linked user does not belong to this school.",
          });
        }
      }

      try {
        const created = await tx.guardian.create({
          data: {
            schoolId,
            userId: dto.userId ?? null,
            firstName: dto.firstName,
            lastName: dto.lastName,
            phone: dto.phone,
            email: dto.email ?? null,
            address: dto.address ?? null,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "GUARDIAN_CREATE",
            resource: "GUARDIAN",
            resourceId: created.id,
            payload: { changedFields: Object.keys(dto) },
          },
        });

        return this.mapGuardian(created);
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "User is already linked to a guardian profile.",
          });
        }
        throw err;
      }
    });
  }

  async updateGuardian(
    schoolId: string,
    actorUserId: string,
    guardianId: string,
    dto: UpdateGuardianDto,
  ): Promise<GuardianResponseDto> {
    this.assertUuid(guardianId, "Guardian");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.guardian.findFirst({
        where: { id: guardianId, schoolId, deletedAt: null },
      });
      if (!existing) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Guardian not found." });
      }

      const updated = await tx.guardian.update({
        where: { id: guardianId },
        data: {
          ...(dto.userId !== undefined ? { userId: dto.userId } : {}),
          ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
          ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
          ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
          ...(dto.email !== undefined ? { email: dto.email } : {}),
          ...(dto.address !== undefined ? { address: dto.address } : {}),
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "GUARDIAN_UPDATE",
          resource: "GUARDIAN",
          resourceId: guardianId,
          payload: { changedFields: Object.keys(dto) },
        },
      });

      return this.mapGuardian(updated);
    });
  }

  async linkGuardianToStudent(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: LinkGuardianDto,
  ): Promise<StudentGuardianLinkResponseDto> {
    this.assertUuid(studentId, "Student");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const [student, guardian] = await Promise.all([
        tx.student.findFirst({ where: { id: studentId, schoolId, deletedAt: null } }),
        tx.guardian.findFirst({ where: { id: dto.guardianId, schoolId, deletedAt: null } }),
      ]);
      if (!student || !guardian) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Student or guardian not found.",
        });
      }

      try {
        const link = await tx.studentGuardian.create({
          data: {
            schoolId,
            studentId,
            guardianId: guardian.id,
            relationship: dto.relationship,
            isPrimary: dto.isPrimary ?? false,
            hasPortalAccess: dto.hasPortalAccess ?? true,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "STUDENT_GUARDIAN_LINK",
            resource: "STUDENT_GUARDIAN",
            resourceId: link.id,
            payload: { studentId, guardianId: guardian.id, changedFields: ["relationship"] },
          },
        });

        return {
          id: link.id,
          guardianId: guardian.id,
          firstName: guardian.firstName,
          lastName: guardian.lastName,
          phone: guardian.phone,
          email: guardian.email,
          relationship: link.relationship,
          isPrimary: link.isPrimary,
          hasPortalAccess: link.hasPortalAccess,
        };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Guardian is already linked to this student.",
          });
        }
        throw err;
      }
    });
  }

  async unlinkGuardianFromStudent(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    guardianId: string,
  ): Promise<PeopleDeleteResponseDto> {
    this.assertUuid(studentId, "Student");
    this.assertUuid(guardianId, "Guardian");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const link = await tx.studentGuardian.findFirst({
        where: { schoolId, studentId, guardianId, deletedAt: null },
      });
      if (!link) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Guardian link not found.",
        });
      }

      const totalLinks = await tx.studentGuardian.count({
        where: { schoolId, studentId, deletedAt: null },
      });
      if (totalLinks <= 1) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "A student must retain at least one guardian.",
        });
      }

      await tx.studentGuardian.update({
        where: { id: link.id },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "STUDENT_GUARDIAN_UNLINK",
          resource: "STUDENT_GUARDIAN",
          resourceId: link.id,
          payload: { studentId, guardianId, changedFields: ["deletedAt"] },
        },
      });

      return { deleted: true };
    });
  }

  // ─── Parent Connection Requests (Non-Enumerating) ─────────────────────────

  async submitParentConnectionRequest(
    schoolId: string,
    actor: PeopleActorContext,
    dto: SubmitParentConnectionRequestDto,
  ): Promise<ParentConnectionSubmitResponseDto> {
    if (!actor.roles.includes("parent")) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message: "Only parent accounts can submit connection requests.",
      });
    }

    const redisClient = this.redis.getClient();
    const rateKey = `people:parent_req:rate:${schoolId}:${actor.userId}`;
    const failKey = `people:parent_req:fail:${schoolId}:${actor.userId}`;
    const lockKey = `people:parent_req:lock:${schoolId}:${actor.userId}`;

    if (redisClient) {
      const lockTtl = await redisClient.ttl(lockKey);
      if (lockTtl > 0) {
        throw new HttpException(
          {
            code: ErrorCode.RATE_LIMIT_EXCEEDED,
            message: "Too many failed connection attempts. Please try again later.",
            retryAfter: lockTtl,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const count = await redisClient.incr(rateKey);
      if (count === 1) {
        await redisClient.expire(rateKey, 900);
      }
      if (count > 5) {
        const ttl = await redisClient.ttl(rateKey);
        throw new HttpException(
          {
            code: ErrorCode.RATE_LIMIT_EXCEEDED,
            message: "Too many connection requests. Please try again later.",
            retryAfter: ttl > 0 ? ttl : 900,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const matchedFound = await this.prisma.withTenant(schoolId, async (tx) => {
      const submittedDob = new Date(`${dto.dateOfBirth}T00:00:00.000Z`);
      const matched = await tx.student.findFirst({
        where: {
          schoolId,
          admissionNumber: dto.admissionNumber.trim(),
          dateOfBirth: submittedDob,
          deletedAt: null,
        },
        select: { id: true },
      });

      const createdReq = await tx.parentConnectionRequest.create({
        data: {
          schoolId,
          parentUserId: actor.userId,
          submittedAdmissionNumber: dto.admissionNumber.trim(),
          submittedDateOfBirth: submittedDob,
          relationship: dto.relationship,
          matchedStudentId: matched?.id ?? null,
          status: "pending",
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actor.userId,
          action: matched ? "PARENT_CONNECTION_SUBMIT" : "PARENT_CONNECTION_FAILED_ATTEMPT",
          resource: "PARENT_CONNECTION_REQUEST",
          resourceId: createdReq.id,
          payload: { matched: Boolean(matched) },
        },
      });

      return Boolean(matched);
    });

    if (redisClient && !matchedFound) {
      const failCount = await redisClient.incr(failKey);
      if (failCount === 1) {
        await redisClient.expire(failKey, 3600);
      }
      if (failCount >= 5) {
        await redisClient.set(lockKey, "1", "EX", 3600);
      }
    }

    return { message: NON_ENUMERATING_CONNECTION_MESSAGE };
  }

  async listParentConnectionRequests(schoolId: string): Promise<ParentConnectionRequestItemDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const rows = await tx.parentConnectionRequest.findMany({
        where: { schoolId },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      return rows.map((r) => ({
        id: r.id,
        parentUserId: r.parentUserId,
        submittedAdmissionNumber: r.submittedAdmissionNumber,
        submittedDateOfBirth: toIsoDate(r.submittedDateOfBirth),
        relationship: r.relationship,
        matchedStudentId: r.matchedStudentId,
        status: r.status,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  async reviewParentConnectionRequest(
    schoolId: string,
    actorUserId: string,
    requestId: string,
    dto: ReviewParentConnectionRequestDto,
  ): Promise<ParentConnectionRequestItemDto> {
    this.assertUuid(requestId, "Parent connection request");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const request = await tx.parentConnectionRequest.findFirst({
        where: { id: requestId, schoolId },
      });
      if (!request) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Parent connection request not found.",
        });
      }
      if (request.status !== "pending") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Connection request has already been reviewed.",
        });
      }

      if (dto.decision === "approve") {
        if (!request.matchedStudentId) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "No matching student record found for this request.",
          });
        }

        let guardian = await tx.guardian.findFirst({
          where: { schoolId, userId: request.parentUserId, deletedAt: null },
        });
        if (!guardian) {
          const parentUser = await tx.user.findFirst({
            where: { id: request.parentUserId, schoolId, deletedAt: null },
          });
          if (!parentUser) {
            throw new BadRequestException({
              code: ErrorCode.BAD_REQUEST,
              message: "Requesting parent user no longer exists.",
            });
          }
          guardian = await tx.guardian.create({
            data: {
              schoolId,
              userId: parentUser.id,
              firstName: parentUser.firstName,
              lastName: parentUser.lastName,
              phone: "Pending",
              email: parentUser.email,
            },
          });
        }

        const existingLink = await tx.studentGuardian.findFirst({
          where: {
            schoolId,
            studentId: request.matchedStudentId,
            guardianId: guardian.id,
            deletedAt: null,
          },
        });
        if (!existingLink) {
          await tx.studentGuardian.create({
            data: {
              schoolId,
              studentId: request.matchedStudentId,
              guardianId: guardian.id,
              relationship: request.relationship,
              isPrimary: false,
              hasPortalAccess: true,
            },
          });
        }
      }

      const nextStatus = dto.decision === "approve" ? "approved" : "rejected";
      const updated = await tx.parentConnectionRequest.update({
        where: { id: requestId },
        data: {
          status: nextStatus,
          reviewedByUserId: actorUserId,
          reviewedAt: new Date(),
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action:
            dto.decision === "approve" ? "PARENT_CONNECTION_APPROVE" : "PARENT_CONNECTION_REJECT",
          resource: "PARENT_CONNECTION_REQUEST",
          resourceId: requestId,
          payload: { changedFields: ["status"] },
        },
      });

      return {
        id: updated.id,
        parentUserId: updated.parentUserId,
        submittedAdmissionNumber: updated.submittedAdmissionNumber,
        submittedDateOfBirth: toIsoDate(updated.submittedDateOfBirth),
        relationship: updated.relationship,
        matchedStudentId: updated.matchedStudentId,
        status: updated.status,
        createdAt: updated.createdAt.toISOString(),
      };
    });
  }

  // ─── Student Photos ───────────────────────────────────────────────────────

  async createPhotoUploadPost(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: CreatePhotoUploadUrlDto,
  ): Promise<PhotoUploadPostResponseDto> {
    this.assertUuid(studentId, "Student");
    const ext =
      dto.contentType === "image/png" ? "png" : dto.contentType === "image/webp" ? "webp" : "jpg";
    const objectKey = `${schoolId}/students/${studentId}/raw-${crypto.randomUUID()}.${ext}`;

    const intent = await this.prisma.withTenant(schoolId, async (tx) => {
      const student = await tx.student.findFirst({
        where: { id: studentId, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!student) {
        throw new NotFoundException({ code: ErrorCode.NOT_FOUND, message: "Student not found." });
      }

      const created = await tx.photoUploadIntent.create({
        data: {
          schoolId,
          studentId,
          objectKey,
          contentType: dto.contentType,
          maxSizeBytes: MAX_STUDENT_PHOTO_BYTES,
          status: "pending",
          expiresAt: new Date(Date.now() + PHOTO_UPLOAD_TTL_SECONDS * 1000),
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "STUDENT_PHOTO_UPLOAD_INIT",
          resource: "STUDENT",
          resourceId: studentId,
          payload: { intentId: created.id },
        },
      });

      return created;
    });

    const presigned = await this.storage.createPresignedPhotoPost({
      objectKey,
      contentType: dto.contentType,
      maxSizeBytes: MAX_STUDENT_PHOTO_BYTES,
    });

    return {
      intentId: intent.id,
      url: presigned.url,
      fields: presigned.fields,
      maxSizeBytes: presigned.maxSizeBytes,
      expiresInSeconds: presigned.expiresInSeconds,
    };
  }

  async confirmPhotoUpload(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: ConfirmPhotoUploadDto,
  ): Promise<PhotoConfirmResponseDto> {
    this.assertUuid(studentId, "Student");
    await this.prisma.withTenant(schoolId, async (tx) => {
      const intent = await tx.photoUploadIntent.findFirst({
        where: {
          id: dto.intentId,
          schoolId,
          studentId,
        },
      });
      if (!intent) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Upload intent not found.",
        });
      }
      if (intent.status !== "pending") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Upload intent has already been processed.",
        });
      }
      if (intent.expiresAt.getTime() < Date.now()) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "Upload intent has expired.",
        });
      }

      await tx.photoUploadIntent.update({
        where: { id: intent.id },
        data: { status: "confirmed" },
      });
      await tx.student.update({
        where: { id: studentId },
        data: { photoStatus: "pending" },
      });
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "STUDENT_PHOTO_CONFIRM",
          resource: "STUDENT",
          resourceId: studentId,
          payload: { intentId: intent.id },
        },
      });
    });

    await this.photoQueue.enqueuePhotoProcessing({
      schoolId,
      studentId,
      intentId: dto.intentId,
    });

    return { photoStatus: "pending" };
  }

  async getPhotoReadUrl(
    schoolId: string,
    actor: PeopleActorContext,
    studentId: string,
    variant: "profile" | "thumb" = "profile",
  ): Promise<PhotoReadUrlResponseDto> {
    this.assertUuid(studentId, "Student");
    const student = await this.prisma.withTenant(schoolId, (tx) =>
      this.findScopedStudentOrThrow(tx, schoolId, actor, studentId),
    );

    const targetKey =
      variant === "thumb" && student.photoThumbKey ? student.photoThumbKey : student.photoKey;
    if (student.photoStatus !== "ready" || !targetKey) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Student photo is not available.",
      });
    }

    const signedUrl = await this.storage.getSignedPhotoReadUrl(targetKey);
    return {
      signedUrl,
      expiresInSeconds: PHOTO_READ_TTL_SECONDS,
    };
  }
}
