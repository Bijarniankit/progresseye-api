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
import type {
  CreateLeaveRequestDto,
  CreateSubstitutionDto,
  CreateTimetablePeriodDto,
  CreateTimetableRoomDto,
  CreateTimetableSlotDto,
  ListLeavesQueryDto,
  ListPeriodsQueryDto,
  ListRoomsQueryDto,
  ListSubstitutionsQueryDto,
  ListTimetableSlotsQueryDto,
  ReviewLeaveRequestDto,
  TeacherLeaveResponseDto,
  TimetableDeleteResponseDto,
  TimetablePeriodResponseDto,
  TimetableRoomResponseDto,
  TimetableSlotResponseDto,
  TimetableSubstitutionResponseDto,
  UpdateTimetablePeriodDto,
  UpdateTimetableRoomDto,
  UpdateTimetableSlotDto,
} from "../dto/timetable.dto";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(id: string, label = "Resource"): void {
  if (!UUID_REGEX.test(id)) {
    throw new NotFoundException(`${label} not found`);
  }
}

function toDateOnlyString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function getIsoDayOfWeek(dateOnly: string): number {
  const day = parseDateOnly(dateOnly).getUTCDay();
  return day === 0 ? 7 : day;
}

function mapPgConstraintError(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  const metaCode =
    err instanceof Prisma.PrismaClientKnownRequestError
      ? ((err.meta as Record<string, unknown> | undefined)?.code as string | undefined)
      : undefined;
  const prismaCode = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined;

  if (
    prismaCode === "P2002" ||
    metaCode === "23505" ||
    metaCode === "23P01" ||
    message.includes("23P01") ||
    message.includes("23505") ||
    message.includes("excl_") ||
    message.includes("_no_overlap") ||
    message.includes("_active_key")
  ) {
    if (message.includes("timetable_periods_no_overlap")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: "Period time range overlaps with an existing period",
      });
    }
    if (message.includes("timetable_periods_school_year_name_active_key")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: "A period with this name already exists in the academic year",
      });
    }
    if (message.includes("timetable_rooms_school_name_active_key")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: "A room with this name already exists",
      });
    }
    if (message.includes("timetable_slots_teacher_no_overlap")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message:
          "Teacher is already scheduled for this day and period in an overlapping date range",
      });
    }
    if (message.includes("timetable_slots_room_no_overlap")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: "Room is already booked for this day and period in an overlapping date range",
      });
    }
    if (message.includes("timetable_slots_section_no_overlap")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message:
          "Section already has a class scheduled for this day and period in an overlapping date range",
      });
    }
    if (message.includes("teacher_leave_requests_no_overlap")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: "An overlapping pending or approved leave request already exists",
      });
    }
    if (message.includes("timetable_substitutions_slot_date_active_key")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: "An active substitution already exists for this slot and date",
      });
    }
    if (message.includes("timetable_substitutions_staff_date_period_active_key")) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message:
          "Substitute teacher is already assigned to another substitution in this period and date",
      });
    }
    throw new ConflictException({
      code: ErrorCode.CONFLICT,
      message: "Scheduling conflict detected",
    });
  }

  throw err;
}

@Injectable()
export class TimetableService {
  constructor(private readonly prisma: PrismaService) {}

  // =========================================================
  // Periods
  // =========================================================

  async listPeriods(
    schoolId: string,
    query: ListPeriodsQueryDto,
  ): Promise<TimetablePeriodResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const rows = await tx.timetablePeriod.findMany({
        where: {
          schoolId,
          deletedAt: null,
          ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
        },
        orderBy: [{ sortOrder: "asc" }, { startMinute: "asc" }],
      });
      return rows.map((r) => ({
        id: r.id,
        schoolId: r.schoolId,
        academicYearId: r.academicYearId,
        name: r.name,
        sortOrder: r.sortOrder,
        startMinute: r.startMinute,
        endMinute: r.endMinute,
        isBreak: r.isBreak,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      }));
    });
  }

  async createPeriod(
    schoolId: string,
    actorUserId: string,
    dto: CreateTimetablePeriodDto,
  ): Promise<TimetablePeriodResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const year = await tx.academicYear.findFirst({
          where: { id: dto.academicYearId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!year) {
          throw new NotFoundException("Academic year not found");
        }

        const created = await tx.timetablePeriod.create({
          data: {
            schoolId,
            academicYearId: dto.academicYearId,
            name: dto.name,
            sortOrder: dto.sortOrder,
            startMinute: dto.startMinute,
            endMinute: dto.endMinute,
            isBreak: dto.isBreak ?? false,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.PERIOD_CREATE",
            resource: "TIMETABLE_PERIOD",
            resourceId: created.id,
            payload: {
              academicYearId: created.academicYearId,
              sortOrder: created.sortOrder,
              startMinute: created.startMinute,
              endMinute: created.endMinute,
              isBreak: created.isBreak,
            },
          },
        });

        return {
          id: created.id,
          schoolId: created.schoolId,
          academicYearId: created.academicYearId,
          name: created.name,
          sortOrder: created.sortOrder,
          startMinute: created.startMinute,
          endMinute: created.endMinute,
          isBreak: created.isBreak,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async updatePeriod(
    schoolId: string,
    actorUserId: string,
    id: string,
    dto: UpdateTimetablePeriodDto,
  ): Promise<TimetablePeriodResponseDto> {
    assertUuid(id, "Period");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const existing = await tx.timetablePeriod.findFirst({
          where: { id, schoolId, deletedAt: null },
        });
        if (!existing) {
          throw new NotFoundException("Period not found");
        }

        const nextStart = dto.startMinute ?? existing.startMinute;
        const nextEnd = dto.endMinute ?? existing.endMinute;
        if (nextStart >= nextEnd) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "startMinute must be strictly before endMinute",
          });
        }

        const updated = await tx.timetablePeriod.update({
          where: { id: existing.id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
            ...(dto.startMinute !== undefined ? { startMinute: dto.startMinute } : {}),
            ...(dto.endMinute !== undefined ? { endMinute: dto.endMinute } : {}),
            ...(dto.isBreak !== undefined ? { isBreak: dto.isBreak } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.PERIOD_UPDATE",
            resource: "TIMETABLE_PERIOD",
            resourceId: updated.id,
            payload: {
              sortOrder: updated.sortOrder,
              startMinute: updated.startMinute,
              endMinute: updated.endMinute,
              isBreak: updated.isBreak,
            },
          },
        });

        return {
          id: updated.id,
          schoolId: updated.schoolId,
          academicYearId: updated.academicYearId,
          name: updated.name,
          sortOrder: updated.sortOrder,
          startMinute: updated.startMinute,
          endMinute: updated.endMinute,
          isBreak: updated.isBreak,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async deletePeriod(
    schoolId: string,
    actorUserId: string,
    id: string,
  ): Promise<TimetableDeleteResponseDto> {
    assertUuid(id, "Period");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.timetablePeriod.findFirst({
        where: { id, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException("Period not found");
      }

      const activeSlotCount = await tx.timetableSlot.count({
        where: { schoolId, periodId: id, deletedAt: null },
      });
      if (activeSlotCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete period while active timetable slots reference it",
        });
      }

      const activeSubCount = await tx.timetableSubstitution.count({
        where: { schoolId, periodId: id, status: "assigned" },
      });
      if (activeSubCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete period while active substitutions reference it",
        });
      }

      await tx.timetablePeriod.update({
        where: { id: existing.id },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.PERIOD_DELETE",
          resource: "TIMETABLE_PERIOD",
          resourceId: existing.id,
          payload: { deleted: true },
        },
      });

      return { deleted: true, id: existing.id };
    });
  }

  // =========================================================
  // Rooms
  // =========================================================

  async listRooms(schoolId: string, query: ListRoomsQueryDto): Promise<TimetableRoomResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const rows = await tx.timetableRoom.findMany({
        where: {
          schoolId,
          deletedAt: null,
          ...(query.includeInactive ? {} : { isActive: true }),
        },
        orderBy: { name: "asc" },
      });
      return rows.map((r) => ({
        id: r.id,
        schoolId: r.schoolId,
        name: r.name,
        building: r.building,
        capacity: r.capacity,
        isActive: r.isActive,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      }));
    });
  }

  async createRoom(
    schoolId: string,
    actorUserId: string,
    dto: CreateTimetableRoomDto,
  ): Promise<TimetableRoomResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const created = await tx.timetableRoom.create({
          data: {
            schoolId,
            name: dto.name,
            building: dto.building ?? null,
            capacity: dto.capacity ?? null,
            isActive: dto.isActive ?? true,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.ROOM_CREATE",
            resource: "TIMETABLE_ROOM",
            resourceId: created.id,
            payload: { isActive: created.isActive, capacity: created.capacity },
          },
        });

        return {
          id: created.id,
          schoolId: created.schoolId,
          name: created.name,
          building: created.building,
          capacity: created.capacity,
          isActive: created.isActive,
          createdAt: created.createdAt.toISOString(),
          updatedAt: created.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async updateRoom(
    schoolId: string,
    actorUserId: string,
    id: string,
    dto: UpdateTimetableRoomDto,
  ): Promise<TimetableRoomResponseDto> {
    assertUuid(id, "Room");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const existing = await tx.timetableRoom.findFirst({
          where: { id, schoolId, deletedAt: null },
        });
        if (!existing) {
          throw new NotFoundException("Room not found");
        }

        const updated = await tx.timetableRoom.update({
          where: { id: existing.id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.building !== undefined ? { building: dto.building } : {}),
            ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
            ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.ROOM_UPDATE",
            resource: "TIMETABLE_ROOM",
            resourceId: updated.id,
            payload: { isActive: updated.isActive, capacity: updated.capacity },
          },
        });

        return {
          id: updated.id,
          schoolId: updated.schoolId,
          name: updated.name,
          building: updated.building,
          capacity: updated.capacity,
          isActive: updated.isActive,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        };
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async deleteRoom(
    schoolId: string,
    actorUserId: string,
    id: string,
  ): Promise<TimetableDeleteResponseDto> {
    assertUuid(id, "Room");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.timetableRoom.findFirst({
        where: { id, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException("Room not found");
      }

      const activeSlotCount = await tx.timetableSlot.count({
        where: { schoolId, roomId: id, deletedAt: null },
      });
      if (activeSlotCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete room while active timetable slots reference it",
        });
      }

      await tx.timetableRoom.update({
        where: { id: existing.id },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.ROOM_DELETE",
          resource: "TIMETABLE_ROOM",
          resourceId: existing.id,
          payload: { deleted: true },
        },
      });

      return { deleted: true, id: existing.id };
    });
  }

  // =========================================================
  // Slots
  // =========================================================

  private async lockStaffRows(
    tx: Prisma.TransactionClient,
    schoolId: string,
    staffIds: string[],
  ): Promise<void> {
    const uniqueSorted = [...new Set(staffIds)].sort();
    for (const staffId of uniqueSorted) {
      await tx.$queryRaw`
        SELECT id FROM staff_profiles
        WHERE id = ${staffId}::uuid AND school_id = ${schoolId}::uuid AND deleted_at IS NULL
        FOR UPDATE
      `;
    }
  }

  private mapSlotRow(
    row: {
      id: string;
      schoolId: string;
      academicYearId: string;
      sectionId: string;
      subjectId: string;
      teacherStaffId: string;
      roomId: string | null;
      periodId: string;
      dayOfWeek: number;
      effectiveFrom: Date;
      effectiveTo: Date;
      createdAt: Date;
      updatedAt: Date;
      section: { name: string; schoolClass: { name: string } };
      subject: { name: string; code: string };
      teacherStaff: {
        id: string;
        firstName: string;
        lastName: string;
        designation: string;
        isActive: boolean;
        userId: string | null;
      };
      room: { name: string } | null;
      period: { name: string; startMinute: number; endMinute: number };
    },
    redactDetails = false,
  ): TimetableSlotResponseDto {
    return {
      id: row.id,
      schoolId: row.schoolId,
      academicYearId: row.academicYearId,
      sectionId: row.sectionId,
      sectionName: row.section.name,
      className: row.section.schoolClass.name,
      subjectId: row.subjectId,
      subjectName: row.subject.name,
      subjectCode: row.subject.code,
      teacherStaffId: row.teacherStaffId,
      teacher: redactDetails
        ? {
            id: row.teacherStaff.id,
            firstName: row.teacherStaff.firstName,
            lastName: row.teacherStaff.lastName,
          }
        : {
            id: row.teacherStaff.id,
            firstName: row.teacherStaff.firstName,
            lastName: row.teacherStaff.lastName,
            designation: row.teacherStaff.designation,
            isActive: row.teacherStaff.isActive,
            isLinkedToUser: row.teacherStaff.userId !== null,
          },
      roomId: row.roomId,
      roomName: row.room?.name ?? null,
      periodId: row.periodId,
      periodName: row.period.name,
      startMinute: row.period.startMinute,
      endMinute: row.period.endMinute,
      dayOfWeek: row.dayOfWeek,
      effectiveFrom: toDateOnlyString(row.effectiveFrom),
      effectiveTo: toDateOnlyString(row.effectiveTo),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async resolveTimetableReadScope(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    academicYearId?: string,
    asOfDate?: string,
  ): Promise<{
    mode: "full" | "teacher" | "scoped";
    redactDetails: boolean;
    allowedSectionIds: string[];
    subSectionIds: string[];
    subTargetDateStr: string | null;
    ownStaffId: string | null;
  }> {
    const userRoles = await tx.userRole.findMany({
      where: { schoolId, userId: actorUserId, role: { deletedAt: null } },
      select: { role: { select: { slug: true } } },
    });
    const roleSlugs = userRoles.map((r) => r.role.slug);

    if (roleSlugs.includes("principal") || permissions.includes("timetable.slot.write")) {
      return {
        mode: "full",
        redactDetails: false,
        allowedSectionIds: [],
        subSectionIds: [],
        subTargetDateStr: null,
        ownStaffId: null,
      };
    }

    if (roleSlugs.includes("teacher")) {
      const ownStaff = await tx.staffProfile.findFirst({
        where: { schoolId, userId: actorUserId, deletedAt: null },
        select: { id: true },
      });
      const sections = await tx.section.findMany({
        where: {
          schoolId,
          deletedAt: null,
          ...(academicYearId ? { academicYearId } : {}),
          OR: [
            { classTeacherUserId: actorUserId },
            {
              sectionSubjects: {
                some: { schoolId, deletedAt: null, teacherUserId: actorUserId },
              },
            },
            ...(ownStaff
              ? [
                  {
                    timetableSlots: {
                      some: { schoolId, deletedAt: null, teacherStaffId: ownStaff.id },
                    },
                  },
                ]
              : []),
          ],
        },
        select: { id: true },
      });

      const subTargetDateStr = asOfDate ?? new Date().toISOString().slice(0, 10);
      let subSectionIds: string[] = [];
      if (ownStaff) {
        const subs = await tx.timetableSubstitution.findMany({
          where: {
            schoolId,
            substituteStaffId: ownStaff.id,
            status: "assigned",
            substituteDate: parseDateOnly(subTargetDateStr),
          },
          select: { slot: { select: { sectionId: true } } },
        });
        subSectionIds = [...new Set(subs.map((s) => s.slot.sectionId))];
      }

      return {
        mode: "teacher",
        redactDetails: false,
        allowedSectionIds: sections.map((s) => s.id),
        subSectionIds,
        subTargetDateStr,
        ownStaffId: ownStaff?.id ?? null,
      };
    }

    const sectionIdSet = new Set<string>();
    let matchedScopedRole = false;

    if (roleSlugs.includes("student")) {
      matchedScopedRole = true;
      const enrollments = await tx.enrollment.findMany({
        where: {
          schoolId,
          deletedAt: null,
          status: "active",
          ...(academicYearId ? { academicYearId } : {}),
          student: { schoolId, userId: actorUserId, deletedAt: null },
        },
        select: { sectionId: true },
      });
      for (const e of enrollments) {
        sectionIdSet.add(e.sectionId);
      }
    }

    if (roleSlugs.includes("parent")) {
      matchedScopedRole = true;
      const enrollments = await tx.enrollment.findMany({
        where: {
          schoolId,
          deletedAt: null,
          status: "active",
          ...(academicYearId ? { academicYearId } : {}),
          student: {
            schoolId,
            deletedAt: null,
            studentGuardians: {
              some: {
                schoolId,
                deletedAt: null,
                hasPortalAccess: true,
                guardian: { schoolId, userId: actorUserId, deletedAt: null },
              },
            },
          },
        },
        select: { sectionId: true },
      });
      for (const e of enrollments) {
        sectionIdSet.add(e.sectionId);
      }
    }

    if (!matchedScopedRole) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Your role is not permitted to view timetable schedules",
      });
    }

    return {
      mode: "scoped",
      redactDetails: true,
      allowedSectionIds: [...sectionIdSet],
      subSectionIds: [],
      subTargetDateStr: null,
      ownStaffId: null,
    };
  }

  private readonly slotInclude = {
    section: {
      select: {
        name: true,
        schoolClass: { select: { name: true } },
      },
    },
    subject: { select: { name: true, code: true } },
    teacherStaff: {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        designation: true,
        isActive: true,
        userId: true,
      },
    },
    room: { select: { name: true } },
    period: { select: { name: true, startMinute: true, endMinute: true } },
  } as const;

  async listSlots(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    query: ListTimetableSlotsQueryDto,
  ): Promise<TimetableSlotResponseDto[]> {
    const asOfDate = query.asOfDate ? parseDateOnly(query.asOfDate) : undefined;
    return this.prisma.withTenant(schoolId, async (tx) => {
      const scope = await this.resolveTimetableReadScope(
        tx,
        schoolId,
        actorUserId,
        permissions,
        query.academicYearId,
        query.asOfDate,
      );

      const teacherAllAllowedSections = new Set([
        ...scope.allowedSectionIds,
        ...scope.subSectionIds,
      ]);

      if (
        scope.mode !== "full" &&
        query.sectionId &&
        !(scope.mode === "teacher"
          ? teacherAllAllowedSections.has(query.sectionId)
          : scope.allowedSectionIds.includes(query.sectionId))
      ) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You do not have access to this section's timetable",
        });
      }

      if (scope.mode === "scoped" && scope.allowedSectionIds.length === 0) {
        return [];
      }

      if (
        scope.mode === "teacher" &&
        scope.allowedSectionIds.length === 0 &&
        scope.subSectionIds.length === 0 &&
        !scope.ownStaffId
      ) {
        return [];
      }

      const subDateObj = scope.subTargetDateStr ? parseDateOnly(scope.subTargetDateStr) : undefined;
      const scopeWhere: Prisma.TimetableSlotWhereInput =
        scope.mode === "full"
          ? {}
          : scope.mode === "scoped"
            ? { sectionId: { in: scope.allowedSectionIds } }
            : {
                OR: [
                  ...(scope.allowedSectionIds.length > 0
                    ? [{ sectionId: { in: scope.allowedSectionIds } }]
                    : []),
                  ...(scope.subSectionIds.length > 0 && subDateObj && scope.subTargetDateStr
                    ? [
                        {
                          sectionId: { in: scope.subSectionIds },
                          effectiveFrom: { lte: subDateObj },
                          effectiveTo: { gte: subDateObj },
                          dayOfWeek: getIsoDayOfWeek(scope.subTargetDateStr),
                        },
                      ]
                    : []),
                  ...(scope.ownStaffId ? [{ teacherStaffId: scope.ownStaffId }] : []),
                ],
              };

      const rows = await tx.timetableSlot.findMany({
        where: {
          schoolId,
          deletedAt: null,
          ...scopeWhere,
          ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
          ...(query.sectionId ? { sectionId: query.sectionId } : {}),
          ...(query.teacherStaffId ? { teacherStaffId: query.teacherStaffId } : {}),
          ...(query.roomId ? { roomId: query.roomId } : {}),
          ...(asOfDate
            ? {
                effectiveFrom: { lte: asOfDate },
                effectiveTo: { gte: asOfDate },
              }
            : {}),
        },
        include: this.slotInclude,
        orderBy: [{ dayOfWeek: "asc" }, { period: { sortOrder: "asc" } }, { effectiveFrom: "asc" }],
      });
      return rows.map((r) => this.mapSlotRow(r, scope.redactDetails));
    });
  }

  async createSlot(
    schoolId: string,
    actorUserId: string,
    dto: CreateTimetableSlotDto,
  ): Promise<TimetableSlotResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        await this.lockStaffRows(tx, schoolId, [dto.teacherStaffId]);

        const [year, section, subject, teacher, period, room] = await Promise.all([
          tx.academicYear.findFirst({
            where: { id: dto.academicYearId, schoolId, deletedAt: null },
            select: { id: true, startDate: true, endDate: true },
          }),
          tx.section.findFirst({
            where: { id: dto.sectionId, schoolId, deletedAt: null },
            select: { id: true, academicYearId: true },
          }),
          tx.subject.findFirst({
            where: { id: dto.subjectId, schoolId, deletedAt: null },
            select: { id: true },
          }),
          tx.staffProfile.findFirst({
            where: { id: dto.teacherStaffId, schoolId, deletedAt: null },
            select: { id: true, isActive: true },
          }),
          tx.timetablePeriod.findFirst({
            where: { id: dto.periodId, schoolId, deletedAt: null },
            select: { id: true, academicYearId: true, isBreak: true },
          }),
          dto.roomId
            ? tx.timetableRoom.findFirst({
                where: { id: dto.roomId, schoolId, deletedAt: null },
                select: { id: true, isActive: true },
              })
            : Promise.resolve(null),
        ]);

        if (!year) throw new NotFoundException("Academic year not found");
        if (!section) throw new NotFoundException("Section not found");
        if (section.academicYearId !== dto.academicYearId) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Section does not belong to the specified academic year",
          });
        }
        if (!subject) throw new NotFoundException("Subject not found");
        if (!teacher) throw new NotFoundException("Teacher staff profile not found");
        if (!teacher.isActive) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Inactive staff member cannot be assigned to a timetable slot",
          });
        }
        if (!period) throw new NotFoundException("Timetable period not found");
        if (period.academicYearId !== dto.academicYearId) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Period does not belong to the specified academic year",
          });
        }
        if (period.isBreak) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Cannot schedule a class slot during a break period",
          });
        }
        if (dto.roomId && (!room || !room.isActive)) {
          throw new NotFoundException("Active timetable room not found");
        }

        const effectiveFrom = parseDateOnly(dto.effectiveFrom);
        const effectiveTo = parseDateOnly(dto.effectiveTo);

        if (effectiveFrom < year.startDate || effectiveTo > year.endDate) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Slot effective dates must fall within the academic year date range",
          });
        }

        // Prevent scheduling a teacher into a slot that overlaps their active substitution assignment
        const conflictingSubstitutions = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM timetable_substitutions
          WHERE school_id = ${schoolId}::uuid
            AND substitute_staff_id = ${dto.teacherStaffId}::uuid
            AND period_id = ${dto.periodId}::uuid
            AND status = 'assigned'
            AND substitute_date BETWEEN ${effectiveFrom}::date AND ${effectiveTo}::date
            AND EXTRACT(ISODOW FROM substitute_date)::int = ${dto.dayOfWeek}
          LIMIT 1
        `;
        if (conflictingSubstitutions.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message:
              "Teacher is already assigned as a substitute in this period on a matching date",
          });
        }

        const created = await tx.timetableSlot.create({
          data: {
            schoolId,
            academicYearId: dto.academicYearId,
            sectionId: dto.sectionId,
            subjectId: dto.subjectId,
            teacherStaffId: dto.teacherStaffId,
            roomId: dto.roomId ?? null,
            periodId: dto.periodId,
            dayOfWeek: dto.dayOfWeek,
            effectiveFrom,
            effectiveTo,
          },
          include: this.slotInclude,
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.SLOT_CREATE",
            resource: "TIMETABLE_SLOT",
            resourceId: created.id,
            payload: {
              academicYearId: created.academicYearId,
              sectionId: created.sectionId,
              subjectId: created.subjectId,
              teacherStaffId: created.teacherStaffId,
              roomId: created.roomId,
              periodId: created.periodId,
              dayOfWeek: created.dayOfWeek,
              effectiveFrom: dto.effectiveFrom,
              effectiveTo: dto.effectiveTo,
            },
          },
        });

        return this.mapSlotRow(created);
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async updateSlot(
    schoolId: string,
    actorUserId: string,
    id: string,
    dto: UpdateTimetableSlotDto,
  ): Promise<TimetableSlotResponseDto> {
    assertUuid(id, "Timetable slot");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const existingPre = await tx.timetableSlot.findFirst({
          where: { id, schoolId, deletedAt: null },
        });
        if (!existingPre) {
          throw new NotFoundException("Timetable slot not found");
        }

        // Canonical lock order: staff_profiles (sorted) -> timetable_slots
        const staffIdsToLock = dto.teacherStaffId
          ? [existingPre.teacherStaffId, dto.teacherStaffId]
          : [existingPre.teacherStaffId];
        await this.lockStaffRows(tx, schoolId, staffIdsToLock);

        const lockedSlots = await tx.$queryRaw<
          Array<{
            id: string;
            academic_year_id: string;
            section_id: string;
            subject_id: string;
            teacher_staff_id: string;
            room_id: string | null;
            period_id: string;
            day_of_week: number;
            effective_from: Date;
            effective_to: Date;
          }>
        >`
          SELECT id, academic_year_id, section_id, subject_id, teacher_staff_id, room_id, period_id, day_of_week, effective_from, effective_to
          FROM timetable_slots
          WHERE id = ${id}::uuid AND school_id = ${schoolId}::uuid AND deleted_at IS NULL
          FOR UPDATE
        `;
        const existing = lockedSlots[0];
        if (!existing) {
          throw new NotFoundException("Timetable slot not found");
        }

        const nextTeacherStaffId = dto.teacherStaffId ?? existing.teacher_staff_id;
        const nextSubjectId = dto.subjectId ?? existing.subject_id;
        const nextRoomId = dto.roomId !== undefined ? dto.roomId : existing.room_id;
        const nextPeriodId = dto.periodId ?? existing.period_id;
        const nextDayOfWeek = dto.dayOfWeek ?? existing.day_of_week;
        const nextEffectiveFrom = dto.effectiveFrom
          ? parseDateOnly(dto.effectiveFrom)
          : existing.effective_from;
        const nextEffectiveTo = dto.effectiveTo
          ? parseDateOnly(dto.effectiveTo)
          : existing.effective_to;

        if (nextEffectiveFrom > nextEffectiveTo) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "effectiveFrom must be on or before effectiveTo",
          });
        }

        const year = await tx.academicYear.findFirst({
          where: { id: existing.academic_year_id, schoolId, deletedAt: null },
          select: { startDate: true, endDate: true },
        });
        if (!year || nextEffectiveFrom < year.startDate || nextEffectiveTo > year.endDate) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Slot effective dates must fall within the academic year date range",
          });
        }

        if (dto.subjectId) {
          const subject = await tx.subject.findFirst({
            where: { id: dto.subjectId, schoolId, deletedAt: null },
            select: { id: true },
          });
          if (!subject) throw new NotFoundException("Subject not found");
        }
        if (dto.teacherStaffId) {
          const teacher = await tx.staffProfile.findFirst({
            where: { id: dto.teacherStaffId, schoolId, deletedAt: null },
            select: { id: true, isActive: true },
          });
          if (!teacher) throw new NotFoundException("Teacher staff profile not found");
          if (!teacher.isActive) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Inactive staff member cannot be assigned to a timetable slot",
            });
          }
        }
        if (dto.periodId) {
          const period = await tx.timetablePeriod.findFirst({
            where: { id: dto.periodId, schoolId, deletedAt: null },
            select: { id: true, academicYearId: true, isBreak: true },
          });
          if (!period) throw new NotFoundException("Timetable period not found");
          if (period.academicYearId !== existing.academic_year_id) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Period does not belong to the slot's academic year",
            });
          }
          if (period.isBreak) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Cannot schedule a class slot during a break period",
            });
          }
        }
        if (dto.roomId) {
          const room = await tx.timetableRoom.findFirst({
            where: { id: dto.roomId, schoolId, deletedAt: null },
            select: { id: true, isActive: true },
          });
          if (!room || !room.isActive) {
            throw new NotFoundException("Active timetable room not found");
          }
        }

        // Check 1: Teacher's own active substitution conflict against the updated slot
        const teacherSubConflict = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM timetable_substitutions
          WHERE school_id = ${schoolId}::uuid
            AND substitute_staff_id = ${nextTeacherStaffId}::uuid
            AND period_id = ${nextPeriodId}::uuid
            AND status = 'assigned'
            AND substitute_date BETWEEN ${nextEffectiveFrom}::date AND ${nextEffectiveTo}::date
            AND EXTRACT(ISODOW FROM substitute_date)::int = ${nextDayOfWeek}
          LIMIT 1
        `;
        if (teacherSubConflict.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message:
              "Teacher is already assigned as a substitute in this period on a matching date",
          });
        }

        // Check 2: Existing active substitutions on THIS slot must remain valid
        const brokenSlotSubs = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM timetable_substitutions
          WHERE school_id = ${schoolId}::uuid
            AND slot_id = ${existing.id}::uuid
            AND status = 'assigned'
            AND (
              period_id <> ${nextPeriodId}::uuid
              OR substitute_staff_id = ${nextTeacherStaffId}::uuid
              OR substitute_date < ${nextEffectiveFrom}::date
              OR substitute_date > ${nextEffectiveTo}::date
              OR EXTRACT(ISODOW FROM substitute_date)::int <> ${nextDayOfWeek}
            )
          LIMIT 1
        `;
        if (brokenSlotSubs.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message:
              "Slot has active substitutions that conflict with the updated teacher, period, or schedule",
          });
        }

        const updated = await tx.timetableSlot.update({
          where: { id: existing.id },
          data: {
            subjectId: nextSubjectId,
            teacherStaffId: nextTeacherStaffId,
            roomId: nextRoomId,
            periodId: nextPeriodId,
            dayOfWeek: nextDayOfWeek,
            effectiveFrom: nextEffectiveFrom,
            effectiveTo: nextEffectiveTo,
          },
          include: this.slotInclude,
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.SLOT_UPDATE",
            resource: "TIMETABLE_SLOT",
            resourceId: updated.id,
            payload: {
              subjectId: updated.subjectId,
              teacherStaffId: updated.teacherStaffId,
              roomId: updated.roomId,
              periodId: updated.periodId,
              dayOfWeek: updated.dayOfWeek,
              effectiveFrom: toDateOnlyString(nextEffectiveFrom),
              effectiveTo: toDateOnlyString(nextEffectiveTo),
            },
          },
        });

        return this.mapSlotRow(updated);
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async deleteSlot(
    schoolId: string,
    actorUserId: string,
    id: string,
  ): Promise<TimetableDeleteResponseDto> {
    assertUuid(id, "Timetable slot");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.timetableSlot.findFirst({
        where: { id, schoolId, deletedAt: null },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundException("Timetable slot not found");
      }

      const activeSubCount = await tx.timetableSubstitution.count({
        where: { schoolId, slotId: id, status: "assigned" },
      });
      if (activeSubCount > 0) {
        throw new ConflictException({
          code: ErrorCode.STRUCTURE_IN_USE,
          message: "Cannot delete slot while active substitutions exist",
        });
      }

      await tx.timetableSlot.update({
        where: { id: existing.id },
        data: { deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.SLOT_DELETE",
          resource: "TIMETABLE_SLOT",
          resourceId: existing.id,
          payload: { deleted: true },
        },
      });

      return { deleted: true, id: existing.id };
    });
  }

  // =========================================================
  // Teacher Leave Requests
  // =========================================================

  private mapLeaveRow(row: {
    id: string;
    schoolId: string;
    staffProfileId: string;
    requestedByUserId: string;
    startDate: Date;
    endDate: Date;
    reason: string;
    status: string;
    reviewedByUserId: string | null;
    reviewedAt: Date | null;
    reviewNote: string | null;
    createdAt: Date;
    updatedAt: Date;
    staffProfile: { firstName: string; lastName: string };
  }): TeacherLeaveResponseDto {
    return {
      id: row.id,
      schoolId: row.schoolId,
      staffProfileId: row.staffProfileId,
      staffName: `${row.staffProfile.firstName} ${row.staffProfile.lastName}`.trim(),
      requestedByUserId: row.requestedByUserId,
      startDate: toDateOnlyString(row.startDate),
      endDate: toDateOnlyString(row.endDate),
      reason: row.reason,
      status: row.status as TeacherLeaveResponseDto["status"],
      reviewedByUserId: row.reviewedByUserId,
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      reviewNote: row.reviewNote,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listLeaves(
    schoolId: string,
    actorUserId: string,
    canApprove: boolean,
    query: ListLeavesQueryDto,
  ): Promise<TeacherLeaveResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      let scopedStaffId = query.staffProfileId;
      if (!canApprove) {
        const ownStaff = await tx.staffProfile.findFirst({
          where: { schoolId, userId: actorUserId, deletedAt: null },
          select: { id: true },
        });
        if (!ownStaff) {
          return [];
        }
        if (scopedStaffId && scopedStaffId !== ownStaff.id) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "You can only view your own leave requests",
          });
        }
        scopedStaffId = ownStaff.id;
      }

      const rows = await tx.teacherLeaveRequest.findMany({
        where: {
          schoolId,
          ...(query.status ? { status: query.status } : {}),
          ...(scopedStaffId ? { staffProfileId: scopedStaffId } : {}),
        },
        include: {
          staffProfile: { select: { firstName: true, lastName: true } },
        },
        orderBy: [{ startDate: "desc" }, { createdAt: "desc" }],
      });
      return rows.map((r) => this.mapLeaveRow(r));
    });
  }

  async createLeaveRequest(
    schoolId: string,
    actorUserId: string,
    canApprove: boolean,
    dto: CreateLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        let targetStaff: { id: string; userId: string | null; isActive: boolean } | null = null;
        if (dto.staffProfileId) {
          targetStaff = await tx.staffProfile.findFirst({
            where: { id: dto.staffProfileId, schoolId, deletedAt: null },
            select: { id: true, userId: true, isActive: true },
          });
          if (!targetStaff) {
            throw new NotFoundException("Staff profile not found");
          }
          if (!canApprove && targetStaff.userId !== actorUserId) {
            throw new ForbiddenException({
              code: ErrorCode.FORBIDDEN,
              message: "You can only submit leave requests for your own staff profile",
            });
          }
        } else {
          targetStaff = await tx.staffProfile.findFirst({
            where: { schoolId, userId: actorUserId, deletedAt: null },
            select: { id: true, userId: true, isActive: true },
          });
          if (!targetStaff) {
            throw new BadRequestException({
              code: ErrorCode.BAD_REQUEST,
              message: "No linked staff profile found for your account",
            });
          }
        }

        if (!targetStaff.isActive) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Cannot submit leave for an inactive staff profile",
          });
        }

        const created = await tx.teacherLeaveRequest.create({
          data: {
            schoolId,
            staffProfileId: targetStaff.id,
            requestedByUserId: actorUserId,
            startDate: parseDateOnly(dto.startDate),
            endDate: parseDateOnly(dto.endDate),
            reason: dto.reason,
            status: "pending",
          },
          include: {
            staffProfile: { select: { firstName: true, lastName: true } },
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.LEAVE_REQUEST_CREATE",
            resource: "TEACHER_LEAVE_REQUEST",
            resourceId: created.id,
            payload: {
              staffProfileId: created.staffProfileId,
              startDate: dto.startDate,
              endDate: dto.endDate,
            },
          },
        });

        return this.mapLeaveRow(created);
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async approveLeave(
    schoolId: string,
    actorUserId: string,
    id: string,
    dto: ReviewLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    assertUuid(id, "Leave request");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existingPre = await tx.teacherLeaveRequest.findFirst({
        where: { id, schoolId },
        select: { id: true, staffProfileId: true },
      });
      if (!existingPre) throw new NotFoundException("Leave request not found");

      // Same FOR UPDATE staff row lock as createSubstitution to serialize leave approval vs substitution assignment
      await this.lockStaffRows(tx, schoolId, [existingPre.staffProfileId]);

      const existing = await tx.teacherLeaveRequest.findFirst({
        where: { id, schoolId },
        include: { staffProfile: { select: { userId: true, firstName: true, lastName: true } } },
      });
      if (!existing) throw new NotFoundException("Leave request not found");

      if (
        existing.staffProfile.userId === actorUserId ||
        existing.requestedByUserId === actorUserId
      ) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You cannot approve your own leave request",
        });
      }
      if (existing.status !== "pending") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Cannot approve leave request in '${existing.status}' status`,
        });
      }

      const conflictingSubstitutions = await tx.timetableSubstitution.findMany({
        where: {
          schoolId,
          substituteStaffId: existing.staffProfileId,
          status: "assigned",
          substituteDate: {
            gte: existing.startDate,
            lte: existing.endDate,
          },
        },
        select: {
          id: true,
          slotId: true,
          periodId: true,
          substituteDate: true,
        },
        orderBy: { substituteDate: "asc" },
      });
      if (conflictingSubstitutions.length > 0) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message:
            "Cannot approve leave while staff member is assigned as a substitute during the leave dates",
          conflictingSubstitutions: conflictingSubstitutions.map((s) => ({
            id: s.id,
            slotId: s.slotId,
            periodId: s.periodId,
            substituteDate: toDateOnlyString(s.substituteDate),
          })),
        });
      }

      const updated = await tx.teacherLeaveRequest.update({
        where: { id: existing.id },
        data: {
          status: "approved",
          reviewedByUserId: actorUserId,
          reviewedAt: new Date(),
          reviewNote: dto.reviewNote ?? null,
        },
        include: { staffProfile: { select: { firstName: true, lastName: true } } },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.LEAVE_APPROVE",
          resource: "TEACHER_LEAVE_REQUEST",
          resourceId: updated.id,
          payload: { staffProfileId: updated.staffProfileId },
        },
      });

      return this.mapLeaveRow(updated);
    });
  }

  async rejectLeave(
    schoolId: string,
    actorUserId: string,
    id: string,
    dto: ReviewLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    assertUuid(id, "Leave request");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.teacherLeaveRequest.findFirst({
        where: { id, schoolId },
        include: { staffProfile: { select: { userId: true, firstName: true, lastName: true } } },
      });
      if (!existing) throw new NotFoundException("Leave request not found");

      if (
        existing.staffProfile.userId === actorUserId ||
        existing.requestedByUserId === actorUserId
      ) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You cannot reject your own leave request",
        });
      }
      if (existing.status !== "pending") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Cannot reject leave request in '${existing.status}' status`,
        });
      }

      const updated = await tx.teacherLeaveRequest.update({
        where: { id: existing.id },
        data: {
          status: "rejected",
          reviewedByUserId: actorUserId,
          reviewedAt: new Date(),
          reviewNote: dto.reviewNote ?? null,
        },
        include: { staffProfile: { select: { firstName: true, lastName: true } } },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.LEAVE_REJECT",
          resource: "TEACHER_LEAVE_REQUEST",
          resourceId: updated.id,
          payload: { staffProfileId: updated.staffProfileId },
        },
      });

      return this.mapLeaveRow(updated);
    });
  }

  async cancelLeave(
    schoolId: string,
    actorUserId: string,
    id: string,
  ): Promise<TeacherLeaveResponseDto> {
    assertUuid(id, "Leave request");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.teacherLeaveRequest.findFirst({
        where: { id, schoolId },
        include: { staffProfile: { select: { userId: true, firstName: true, lastName: true } } },
      });
      if (!existing) throw new NotFoundException("Leave request not found");

      if (
        existing.requestedByUserId !== actorUserId &&
        existing.staffProfile.userId !== actorUserId
      ) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You can only cancel your own leave request",
        });
      }
      if (existing.status !== "pending" && existing.status !== "approved") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Cannot cancel leave request in '${existing.status}' status`,
        });
      }

      const updated = await tx.teacherLeaveRequest.update({
        where: { id: existing.id },
        data: { status: "cancelled" },
        include: { staffProfile: { select: { firstName: true, lastName: true } } },
      });

      const cancelledSubs = await tx.timetableSubstitution.updateMany({
        where: { schoolId, leaveRequestId: existing.id, status: "assigned" },
        data: { status: "cancelled" },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.LEAVE_CANCEL",
          resource: "TEACHER_LEAVE_REQUEST",
          resourceId: updated.id,
          payload: {
            staffProfileId: updated.staffProfileId,
            cancelledSubstitutionsCount: cancelledSubs.count,
          },
        },
      });

      return this.mapLeaveRow(updated);
    });
  }

  async revokeLeave(
    schoolId: string,
    actorUserId: string,
    id: string,
    dto: ReviewLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    assertUuid(id, "Leave request");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.teacherLeaveRequest.findFirst({
        where: { id, schoolId },
        include: { staffProfile: { select: { userId: true, firstName: true, lastName: true } } },
      });
      if (!existing) throw new NotFoundException("Leave request not found");

      if (
        existing.staffProfile.userId === actorUserId ||
        existing.requestedByUserId === actorUserId
      ) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You cannot revoke your own leave request",
        });
      }
      if (existing.status !== "approved") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Cannot revoke leave request in '${existing.status}' status`,
        });
      }

      const updated = await tx.teacherLeaveRequest.update({
        where: { id: existing.id },
        data: {
          status: "revoked",
          reviewedByUserId: actorUserId,
          reviewedAt: new Date(),
          reviewNote: dto.reviewNote ?? existing.reviewNote,
        },
        include: { staffProfile: { select: { firstName: true, lastName: true } } },
      });

      const cancelledSubs = await tx.timetableSubstitution.updateMany({
        where: { schoolId, leaveRequestId: existing.id, status: "assigned" },
        data: { status: "cancelled" },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.LEAVE_REVOKE",
          resource: "TEACHER_LEAVE_REQUEST",
          resourceId: updated.id,
          payload: {
            staffProfileId: updated.staffProfileId,
            cancelledSubstitutionsCount: cancelledSubs.count,
          },
        },
      });

      return this.mapLeaveRow(updated);
    });
  }

  // =========================================================
  // Substitutions
  // =========================================================

  private readonly substitutionInclude = {
    period: { select: { name: true } },
    slot: {
      select: {
        sectionId: true,
        section: { select: { name: true } },
        subject: { select: { name: true } },
      },
    },
    substituteStaff: { select: { firstName: true, lastName: true } },
  } as const;

  private mapSubstitutionRow(
    row: {
      id: string;
      schoolId: string;
      slotId: string;
      periodId: string;
      substituteDate: Date;
      substituteStaffId: string;
      leaveRequestId: string | null;
      assignedByUserId: string;
      status: string;
      notes: string | null;
      createdAt: Date;
      updatedAt: Date;
      period: { name: string };
      slot: {
        sectionId: string;
        section: { name: string };
        subject: { name: string };
      };
      substituteStaff: { firstName: string; lastName: string };
    },
    redactDetails = false,
  ): TimetableSubstitutionResponseDto {
    return {
      id: row.id,
      schoolId: row.schoolId,
      slotId: row.slotId,
      periodId: row.periodId,
      periodName: row.period.name,
      sectionId: row.slot.sectionId,
      sectionName: row.slot.section.name,
      subjectName: row.slot.subject.name,
      substituteDate: toDateOnlyString(row.substituteDate),
      ...(redactDetails ? {} : { substituteStaffId: row.substituteStaffId }),
      substituteStaffName:
        `${row.substituteStaff.firstName} ${row.substituteStaff.lastName}`.trim(),
      leaveRequestId: redactDetails ? null : row.leaveRequestId,
      assignedByUserId: redactDetails ? null : row.assignedByUserId,
      status: row.status as TimetableSubstitutionResponseDto["status"],
      notes: redactDetails ? null : row.notes,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listSubstitutions(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    query: ListSubstitutionsQueryDto,
  ): Promise<TimetableSubstitutionResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const scope = await this.resolveTimetableReadScope(
        tx,
        schoolId,
        actorUserId,
        permissions,
        undefined,
        query.date,
      );

      if (scope.mode === "scoped" && scope.allowedSectionIds.length === 0) {
        return [];
      }
      if (
        scope.mode === "teacher" &&
        scope.allowedSectionIds.length === 0 &&
        scope.subSectionIds.length === 0 &&
        !scope.ownStaffId
      ) {
        return [];
      }

      const scopeWhere: Prisma.TimetableSubstitutionWhereInput =
        scope.mode === "full"
          ? {}
          : scope.mode === "scoped"
            ? { slot: { sectionId: { in: scope.allowedSectionIds } } }
            : {
                OR: [
                  ...(scope.allowedSectionIds.length > 0
                    ? [{ slot: { sectionId: { in: scope.allowedSectionIds } } }]
                    : []),
                  ...(scope.subSectionIds.length > 0 && scope.subTargetDateStr
                    ? [
                        {
                          slot: { sectionId: { in: scope.subSectionIds } },
                          substituteDate: parseDateOnly(scope.subTargetDateStr),
                        },
                      ]
                    : []),
                  ...(scope.ownStaffId
                    ? [
                        { substituteStaffId: scope.ownStaffId },
                        { slot: { teacherStaffId: scope.ownStaffId } },
                      ]
                    : []),
                ],
              };

      const rows = await tx.timetableSubstitution.findMany({
        where: {
          schoolId,
          ...scopeWhere,
          ...(query.date ? { substituteDate: parseDateOnly(query.date) } : {}),
          ...(query.fromDate || query.toDate
            ? {
                substituteDate: {
                  ...(query.fromDate ? { gte: parseDateOnly(query.fromDate) } : {}),
                  ...(query.toDate ? { lte: parseDateOnly(query.toDate) } : {}),
                },
              }
            : {}),
          ...(query.slotId ? { slotId: query.slotId } : {}),
          ...(query.substituteStaffId ? { substituteStaffId: query.substituteStaffId } : {}),
          ...(query.leaveRequestId ? { leaveRequestId: query.leaveRequestId } : {}),
          ...(query.status ? { status: query.status } : {}),
        },
        include: this.substitutionInclude,
        orderBy: [{ substituteDate: "desc" }, { createdAt: "desc" }],
      });
      return rows.map((r) => this.mapSubstitutionRow(r, scope.redactDetails));
    });
  }

  async createSubstitution(
    schoolId: string,
    actorUserId: string,
    dto: CreateSubstitutionDto,
  ): Promise<TimetableSubstitutionResponseDto> {
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        // Canonical lock order: staff_profiles -> timetable_slots
        await this.lockStaffRows(tx, schoolId, [dto.substituteStaffId]);

        const lockedSlots = await tx.$queryRaw<
          Array<{
            id: string;
            teacher_staff_id: string;
            period_id: string;
            day_of_week: number;
            effective_from: Date;
            effective_to: Date;
          }>
        >`
          SELECT id, teacher_staff_id, period_id, day_of_week, effective_from, effective_to
          FROM timetable_slots
          WHERE id = ${dto.slotId}::uuid AND school_id = ${schoolId}::uuid AND deleted_at IS NULL
          FOR UPDATE
        `;
        const slot = lockedSlots[0];
        if (!slot) {
          throw new NotFoundException("Timetable slot not found");
        }

        const subDate = parseDateOnly(dto.substituteDate);
        if (subDate < slot.effective_from || subDate > slot.effective_to) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Substitute date falls outside the slot's effective date range",
          });
        }
        if (getIsoDayOfWeek(dto.substituteDate) !== slot.day_of_week) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Substitute date day of week does not match the slot's day of week",
          });
        }
        if (dto.substituteStaffId === slot.teacher_staff_id) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Substitute cannot be the same as the slot's assigned teacher",
          });
        }

        const substituteStaff = await tx.staffProfile.findFirst({
          where: { id: dto.substituteStaffId, schoolId, deletedAt: null },
          select: { id: true, isActive: true },
        });
        if (!substituteStaff || !substituteStaff.isActive) {
          throw new NotFoundException("Active substitute staff profile not found");
        }

        if (dto.leaveRequestId) {
          const leave = await tx.teacherLeaveRequest.findFirst({
            where: { id: dto.leaveRequestId, schoolId },
            select: {
              id: true,
              status: true,
              staffProfileId: true,
              startDate: true,
              endDate: true,
            },
          });
          if (!leave) {
            throw new NotFoundException("Leave request not found");
          }
          if (leave.status !== "approved") {
            throw new ConflictException({
              code: ErrorCode.CONFLICT,
              message: "Leave request must be approved before assigning a substitution",
            });
          }
          if (leave.staffProfileId !== slot.teacher_staff_id) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Leave request does not belong to the slot's assigned teacher",
            });
          }
          if (subDate < leave.startDate || subDate > leave.endDate) {
            throw new BadRequestException({
              code: ErrorCode.VALIDATION_ERROR,
              message: "Substitute date falls outside the approved leave date range",
            });
          }
        }

        // Substitute cannot be on approved leave on substituteDate
        const substituteOnLeave = await tx.teacherLeaveRequest.findFirst({
          where: {
            schoolId,
            staffProfileId: dto.substituteStaffId,
            status: "approved",
            startDate: { lte: subDate },
            endDate: { gte: subDate },
          },
          select: { id: true },
        });
        if (substituteOnLeave) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Substitute teacher is on approved leave on this date",
          });
        }

        // Substitute cannot already teach a scheduled slot in the same day/period/date
        const ownSlotConflict = await tx.timetableSlot.findFirst({
          where: {
            schoolId,
            teacherStaffId: dto.substituteStaffId,
            dayOfWeek: slot.day_of_week,
            periodId: slot.period_id,
            deletedAt: null,
            effectiveFrom: { lte: subDate },
            effectiveTo: { gte: subDate },
          },
          select: { id: true },
        });
        if (ownSlotConflict) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Substitute teacher already has a scheduled class in this period",
          });
        }

        const created = await tx.timetableSubstitution.create({
          data: {
            schoolId,
            slotId: slot.id,
            periodId: slot.period_id,
            substituteDate: subDate,
            substituteStaffId: dto.substituteStaffId,
            leaveRequestId: dto.leaveRequestId ?? null,
            assignedByUserId: actorUserId,
            status: "assigned",
            notes: dto.notes ?? null,
          },
          include: this.substitutionInclude,
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "TIMETABLE.SUBSTITUTION_CREATE",
            resource: "TIMETABLE_SUBSTITUTION",
            resourceId: created.id,
            payload: {
              slotId: created.slotId,
              periodId: created.periodId,
              substituteDate: dto.substituteDate,
              substituteStaffId: created.substituteStaffId,
              leaveRequestId: created.leaveRequestId,
            },
          },
        });

        return this.mapSubstitutionRow(created);
      });
    } catch (err) {
      mapPgConstraintError(err);
    }
  }

  async cancelSubstitution(
    schoolId: string,
    actorUserId: string,
    id: string,
  ): Promise<TimetableSubstitutionResponseDto> {
    assertUuid(id, "Substitution");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.timetableSubstitution.findFirst({
        where: { id, schoolId },
      });
      if (!existing) {
        throw new NotFoundException("Substitution not found");
      }
      if (existing.status !== "assigned") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Cannot cancel substitution in '${existing.status}' status`,
        });
      }

      const updated = await tx.timetableSubstitution.update({
        where: { id: existing.id },
        data: { status: "cancelled" },
        include: this.substitutionInclude,
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TIMETABLE.SUBSTITUTION_CANCEL",
          resource: "TIMETABLE_SUBSTITUTION",
          resourceId: updated.id,
          payload: {
            slotId: updated.slotId,
            substituteDate: toDateOnlyString(updated.substituteDate),
          },
        },
      });

      return this.mapSubstitutionRow(updated);
    });
  }
}
