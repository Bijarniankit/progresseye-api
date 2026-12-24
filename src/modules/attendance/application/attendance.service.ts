import * as crypto from "node:crypto";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { buildSimpleXlsxBuffer } from "../../imports/domain/import-parser";
import {
  decryptDeviceSecret,
  encryptDeviceSecret,
  sanitizeCsvCell,
  verifyDeviceHmacSignature,
} from "../domain/device-crypto";
import type {
  AttendanceDeviceResponseDto,
  AttendanceRecordResponseDto,
  AttendanceSettingsResponseDto,
  BulkMarkAttendanceDto,
  BulkMarkAttendanceResponseDto,
  CreateAttendanceDeviceDto,
  CreateAttendanceDeviceResponseDto,
  DevicePunchDto,
  DevicePunchResponseDto,
  ExportAttendanceQueryDto,
  ListAttendanceRecordsQueryDto,
  MonthlyAttendanceReportQueryDto,
  MonthlyAttendanceStudentSummaryDto,
  StudentAttendanceHistoryQueryDto,
  StudentAttendanceHistoryResponseDto,
  UpdateAttendanceSettingsDto,
} from "../dto/attendance.dto";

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

function getTodayDateOnly(): string {
  return new Date().toISOString().slice(0, 10);
}

function monthRange(month: string): { start: Date; end: Date } {
  const [yStr, mStr] = month.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 0));
  return { start, end };
}

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfigService,
  ) {}

  private getDeviceMasterSecret(): string {
    return this.config.get("AUTH_GRACE_ENC_KEY");
  }

  // =========================================================
  // Settings
  // =========================================================

  async getSettings(schoolId: string): Promise<AttendanceSettingsResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const school = await tx.school.findFirst({
        where: { id: schoolId, deletedAt: null },
        select: { id: true, attendanceMode: true },
      });
      if (!school) throw new NotFoundException("School not found");
      return {
        schoolId: school.id,
        attendanceMode: school.attendanceMode as "daily" | "period",
      };
    });
  }

  async updateSettings(
    schoolId: string,
    actorUserId: string,
    dto: UpdateAttendanceSettingsDto,
  ): Promise<AttendanceSettingsResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const school = await tx.school.findFirst({
        where: { id: schoolId, deletedAt: null },
        select: { id: true, attendanceMode: true },
      });
      if (!school) throw new NotFoundException("School not found");

      const updated = await tx.school.update({
        where: { id: school.id },
        data: { attendanceMode: dto.attendanceMode },
        select: { id: true, attendanceMode: true },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ATTENDANCE.SETTINGS_UPDATE",
          resource: "SCHOOL",
          resourceId: updated.id,
          payload: { attendanceMode: updated.attendanceMode },
        },
      });

      return {
        schoolId: updated.id,
        attendanceMode: updated.attendanceMode as "daily" | "period",
      };
    });
  }

  // =========================================================
  // Role & Substitute Date-Limited Scoping
  // =========================================================

  private async resolveTeacherAllowedSectionsForDate(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actorUserId: string,
    targetDateStr: string,
    academicYearId?: string,
  ): Promise<Set<string>> {
    const targetDate = parseDateOnly(targetDateStr);
    const dayOfWeek = getIsoDayOfWeek(targetDateStr);
    const ownStaff = await tx.staffProfile.findFirst({
      where: { schoolId, userId: actorUserId, deletedAt: null },
      select: { id: true },
    });

    const permanentSections = await tx.section.findMany({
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
                    some: {
                      schoolId,
                      deletedAt: null,
                      teacherStaffId: ownStaff.id,
                      dayOfWeek,
                      effectiveFrom: { lte: targetDate },
                      effectiveTo: { gte: targetDate },
                    },
                  },
                },
              ]
            : []),
        ],
      },
      select: { id: true },
    });

    const allowed = new Set<string>(permanentSections.map((s) => s.id));

    if (ownStaff) {
      const subs = await tx.timetableSubstitution.findMany({
        where: {
          schoolId,
          substituteStaffId: ownStaff.id,
          status: "assigned",
          substituteDate: targetDate,
        },
        select: { slot: { select: { sectionId: true } } },
      });
      for (const sub of subs) {
        allowed.add(sub.slot.sectionId);
      }
    }

    return allowed;
  }

  private async resolveReadScope(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    targetDateStr?: string,
    academicYearId?: string,
  ): Promise<{
    mode: "full" | "teacher" | "student_scoped";
    allowedSectionIds: Set<string>;
    allowedStudentIds: Set<string>;
  }> {
    const userRoles = await tx.userRole.findMany({
      where: { schoolId, userId: actorUserId, role: { deletedAt: null } },
      select: { role: { select: { slug: true } } },
    });
    const roleSlugs = userRoles.map((r) => r.role.slug);

    if (roleSlugs.includes("principal") || permissions.includes("attendance.override.manage")) {
      return {
        mode: "full",
        allowedSectionIds: new Set(),
        allowedStudentIds: new Set(),
      };
    }

    if (roleSlugs.includes("teacher")) {
      const allowedSectionIds = await this.resolveTeacherAllowedSectionsForDate(
        tx,
        schoolId,
        actorUserId,
        targetDateStr ?? getTodayDateOnly(),
        academicYearId,
      );
      return {
        mode: "teacher",
        allowedSectionIds,
        allowedStudentIds: new Set(),
      };
    }

    const allowedStudentIds = new Set<string>();
    let matched = false;

    if (roleSlugs.includes("student")) {
      matched = true;
      const students = await tx.student.findMany({
        where: { schoolId, userId: actorUserId, deletedAt: null },
        select: { id: true },
      });
      for (const s of students) allowedStudentIds.add(s.id);
    }

    if (roleSlugs.includes("parent")) {
      matched = true;
      const children = await tx.student.findMany({
        where: {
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
        select: { id: true },
      });
      for (const c of children) allowedStudentIds.add(c.id);
    }

    if (!matched) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Your role is not permitted to access attendance records",
      });
    }

    return {
      mode: "student_scoped",
      allowedSectionIds: new Set(),
      allowedStudentIds,
    };
  }

  // =========================================================
  // Bulk Marking & Outbox
  // =========================================================

  async bulkMark(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    dto: BulkMarkAttendanceDto,
  ): Promise<BulkMarkAttendanceResponseDto> {
    const todayStr = getTodayDateOnly();
    const attendanceDate = parseDateOnly(dto.attendanceDate);

    return this.prisma.withTenant(schoolId, async (tx) => {
      const [school, year, section, userRoles] = await Promise.all([
        tx.school.findFirst({
          where: { id: schoolId, deletedAt: null },
          select: { id: true, attendanceMode: true },
        }),
        tx.academicYear.findFirst({
          where: { id: dto.academicYearId, schoolId, deletedAt: null },
          select: { id: true, startDate: true, endDate: true },
        }),
        tx.section.findFirst({
          where: { id: dto.sectionId, schoolId, deletedAt: null },
          select: { id: true, academicYearId: true },
        }),
        tx.userRole.findMany({
          where: { schoolId, userId: actorUserId, role: { deletedAt: null } },
          select: { role: { select: { slug: true } } },
        }),
      ]);

      if (!school) throw new NotFoundException("School not found");
      if (!year) throw new NotFoundException("Academic year not found");
      if (!section) throw new NotFoundException("Section not found");
      if (section.academicYearId !== dto.academicYearId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Section does not belong to the specified academic year",
        });
      }
      if (attendanceDate < year.startDate || attendanceDate > year.endDate) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Attendance date must fall within the academic year date range",
        });
      }

      // Single source of truth: school.attendanceMode
      if (school.attendanceMode === "daily" && dto.periodId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "periodId must not be provided when school attendance_mode is 'daily'",
        });
      }
      if (school.attendanceMode === "period") {
        if (!dto.periodId) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "periodId is required when school attendance_mode is 'period'",
          });
        }
        const period = await tx.timetablePeriod.findFirst({
          where: {
            id: dto.periodId,
            schoolId,
            academicYearId: dto.academicYearId,
            deletedAt: null,
          },
          select: { id: true, isBreak: true },
        });
        if (!period) throw new NotFoundException("Timetable period not found");
        if (period.isBreak) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "Cannot mark attendance during a break period",
          });
        }
      }

      const roleSlugs = userRoles.map((r) => r.role.slug);
      const hasOverride =
        roleSlugs.includes("principal") || permissions.includes("attendance.override.manage");

      if (!hasOverride) {
        if (dto.attendanceDate !== todayStr) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "Teachers can only mark or edit attendance for today",
          });
        }
        if (!roleSlugs.includes("teacher")) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "Your role is not permitted to mark attendance",
          });
        }
        const allowedSections = await this.resolveTeacherAllowedSectionsForDate(
          tx,
          schoolId,
          actorUserId,
          dto.attendanceDate,
          dto.academicYearId,
        );
        if (!allowedSections.has(dto.sectionId)) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "You are not assigned or substituting for this section on this date",
          });
        }
      } else if (dto.attendanceDate !== todayStr) {
        if (!dto.overrideReason || dto.overrideReason.trim().length < 3) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "overrideReason is required when editing past or future attendance",
          });
        }
      }

      // Deduplicate entries by studentId (last wins) and verify active enrollments
      const entryMap = new Map<string, { status: string; remarks: string | null }>();
      for (const e of dto.entries) {
        entryMap.set(e.studentId, { status: e.status, remarks: e.remarks ?? null });
      }
      const studentIds = [...entryMap.keys()];

      const enrollments = await tx.enrollment.findMany({
        where: {
          schoolId,
          academicYearId: dto.academicYearId,
          sectionId: dto.sectionId,
          studentId: { in: studentIds },
          status: "active",
          deletedAt: null,
        },
        select: { studentId: true },
      });
      const enrolledSet = new Set(enrollments.map((e) => e.studentId));
      const missingStudent = studentIds.find((id) => !enrolledSet.has(id));
      if (missingStudent) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "One or more students are not actively enrolled in this section",
        });
      }

      const periodId = school.attendanceMode === "period" ? (dto.periodId ?? null) : null;
      const overrideReason =
        hasOverride && dto.attendanceDate !== todayStr
          ? (dto.overrideReason?.trim() ?? null)
          : null;

      let absentOutboxCount = 0;

      for (const [studentId, val] of entryMap.entries()) {
        if (periodId === null) {
          await tx.$executeRaw`
            INSERT INTO attendance_records (
              id, school_id, academic_year_id, section_id, student_id, period_id,
              attendance_date, status, source, marked_by_user_id, override_reason, remarks,
              created_at, updated_at
            )
            VALUES (
              gen_random_uuid(), ${schoolId}::uuid, ${dto.academicYearId}::uuid, ${dto.sectionId}::uuid,
              ${studentId}::uuid, NULL, ${attendanceDate}::date, ${val.status}, 'manual',
              ${actorUserId}::uuid, ${overrideReason}, ${val.remarks}, NOW(), NOW()
            )
            ON CONFLICT (school_id, student_id, attendance_date) WHERE period_id IS NULL
            DO UPDATE SET
              status = EXCLUDED.status,
              source = 'manual',
              marked_by_user_id = EXCLUDED.marked_by_user_id,
              override_reason = EXCLUDED.override_reason,
              remarks = EXCLUDED.remarks,
              updated_at = NOW()
          `;
        } else {
          await tx.$executeRaw`
            INSERT INTO attendance_records (
              id, school_id, academic_year_id, section_id, student_id, period_id,
              attendance_date, status, source, marked_by_user_id, override_reason, remarks,
              created_at, updated_at
            )
            VALUES (
              gen_random_uuid(), ${schoolId}::uuid, ${dto.academicYearId}::uuid, ${dto.sectionId}::uuid,
              ${studentId}::uuid, ${periodId}::uuid, ${attendanceDate}::date, ${val.status}, 'manual',
              ${actorUserId}::uuid, ${overrideReason}, ${val.remarks}, NOW(), NOW()
            )
            ON CONFLICT (school_id, student_id, attendance_date, period_id) WHERE period_id IS NOT NULL
            DO UPDATE SET
              status = EXCLUDED.status,
              source = 'manual',
              marked_by_user_id = EXCLUDED.marked_by_user_id,
              override_reason = EXCLUDED.override_reason,
              remarks = EXCLUDED.remarks,
              updated_at = NOW()
          `;
        }

        if (val.status === "absent") {
          await tx.outboxEvent.create({
            data: {
              schoolId,
              eventType: "ATTENDANCE.STUDENT_ABSENT",
              payload: {
                schoolId,
                studentId,
                sectionId: dto.sectionId,
                academicYearId: dto.academicYearId,
                attendanceDate: dto.attendanceDate,
                periodId,
              },
              status: "PENDING",
            },
          });
          absentOutboxCount += 1;
        }
      }

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action:
            hasOverride && dto.attendanceDate !== todayStr
              ? "ATTENDANCE.OVERRIDE_MARK"
              : "ATTENDANCE.MARK_BULK",
          resource: "ATTENDANCE_RECORD",
          resourceId: dto.sectionId,
          payload: {
            academicYearId: dto.academicYearId,
            sectionId: dto.sectionId,
            attendanceDate: dto.attendanceDate,
            periodId,
            markedCount: studentIds.length,
            absentOutboxCount,
            ...(overrideReason ? { overrideReason } : {}),
          },
        },
      });

      const savedRows = await tx.attendanceRecord.findMany({
        where: {
          schoolId,
          sectionId: dto.sectionId,
          attendanceDate,
          periodId,
          studentId: { in: studentIds },
        },
        include: {
          student: {
            select: { admissionNumber: true, firstName: true, lastName: true },
          },
        },
        orderBy: { student: { admissionNumber: "asc" } },
      });

      return {
        markedCount: savedRows.length,
        absentOutboxCount,
        records: savedRows.map((r) => ({
          id: r.id,
          schoolId: r.schoolId,
          academicYearId: r.academicYearId,
          sectionId: r.sectionId,
          studentId: r.studentId,
          admissionNumber: r.student.admissionNumber,
          studentName: `${r.student.firstName} ${r.student.lastName}`.trim(),
          periodId: r.periodId,
          attendanceDate: toDateOnlyString(r.attendanceDate),
          status: r.status as AttendanceRecordResponseDto["status"],
          source: r.source as AttendanceRecordResponseDto["source"],
          markedByUserId: r.markedByUserId,
          overrideReason: r.overrideReason,
          remarks: r.remarks,
          createdAt: r.createdAt.toISOString(),
          updatedAt: r.updatedAt.toISOString(),
        })),
      };
    });
  }

  // =========================================================
  // Read & Reports
  // =========================================================

  async listRecords(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    query: ListAttendanceRecordsQueryDto,
  ): Promise<AttendanceRecordResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const scope = await this.resolveReadScope(
        tx,
        schoolId,
        actorUserId,
        permissions,
        query.attendanceDate,
        query.academicYearId,
      );

      if (scope.mode === "teacher") {
        if (query.sectionId && !scope.allowedSectionIds.has(query.sectionId)) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "You do not have access to this section's attendance",
          });
        }
        if (scope.allowedSectionIds.size === 0) return [];
      }

      if (scope.mode === "student_scoped") {
        if (query.studentId && !scope.allowedStudentIds.has(query.studentId)) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "You do not have access to this student's attendance",
          });
        }
        if (scope.allowedStudentIds.size === 0) return [];
      }

      const rows = await tx.attendanceRecord.findMany({
        where: {
          schoolId,
          ...(scope.mode === "teacher" ? { sectionId: { in: [...scope.allowedSectionIds] } } : {}),
          ...(scope.mode === "student_scoped"
            ? { studentId: { in: [...scope.allowedStudentIds] } }
            : {}),
          ...(query.academicYearId ? { academicYearId: query.academicYearId } : {}),
          ...(query.sectionId ? { sectionId: query.sectionId } : {}),
          ...(query.studentId ? { studentId: query.studentId } : {}),
          ...(query.periodId ? { periodId: query.periodId } : {}),
          ...(query.attendanceDate
            ? { attendanceDate: parseDateOnly(query.attendanceDate) }
            : query.fromDate || query.toDate
              ? {
                  attendanceDate: {
                    ...(query.fromDate ? { gte: parseDateOnly(query.fromDate) } : {}),
                    ...(query.toDate ? { lte: parseDateOnly(query.toDate) } : {}),
                  },
                }
              : {}),
        },
        include: {
          student: {
            select: { admissionNumber: true, firstName: true, lastName: true },
          },
        },
        orderBy: [{ attendanceDate: "desc" }, { student: { admissionNumber: "asc" } }],
      });

      return rows.map((r) => ({
        id: r.id,
        schoolId: r.schoolId,
        academicYearId: r.academicYearId,
        sectionId: r.sectionId,
        studentId: r.studentId,
        admissionNumber: r.student.admissionNumber,
        studentName: `${r.student.firstName} ${r.student.lastName}`.trim(),
        periodId: r.periodId,
        attendanceDate: toDateOnlyString(r.attendanceDate),
        status: r.status as AttendanceRecordResponseDto["status"],
        source: r.source as AttendanceRecordResponseDto["source"],
        markedByUserId: r.markedByUserId,
        overrideReason: r.overrideReason,
        remarks: r.remarks,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      }));
    });
  }

  private async resolveAuthoritativePeriodFilter(
    tx: Prisma.TransactionClient,
    schoolId: string,
    academicYearId: string,
  ): Promise<{ mode: "daily" | "period"; periodId: string | null }> {
    const school = await tx.school.findFirstOrThrow({
      where: { id: schoolId, deletedAt: null },
      select: { attendanceMode: true },
    });
    if (school.attendanceMode === "daily") {
      return { mode: "daily", periodId: null };
    }
    const period1 = await tx.timetablePeriod.findFirst({
      where: { schoolId, academicYearId, deletedAt: null, isBreak: false },
      orderBy: [{ sortOrder: "asc" }, { startMinute: "asc" }],
      select: { id: true },
    });
    return { mode: "period", periodId: period1?.id ?? null };
  }

  async getMonthlyReport(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    query: MonthlyAttendanceReportQueryDto,
  ): Promise<MonthlyAttendanceStudentSummaryDto[]> {
    const { start, end } = monthRange(query.month);

    return this.prisma.withTenant(schoolId, async (tx) => {
      const scope = await this.resolveReadScope(
        tx,
        schoolId,
        actorUserId,
        permissions,
        undefined,
        query.academicYearId,
      );

      if (scope.mode === "teacher") {
        if (query.sectionId && !scope.allowedSectionIds.has(query.sectionId)) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "You do not have access to this section's report",
          });
        }
        if (scope.allowedSectionIds.size === 0) return [];
      }
      if (scope.mode === "student_scoped" && scope.allowedStudentIds.size === 0) {
        return [];
      }

      const authPeriod = await this.resolveAuthoritativePeriodFilter(
        tx,
        schoolId,
        query.academicYearId,
      );
      if (authPeriod.mode === "period" && !authPeriod.periodId) {
        return [];
      }

      const enrollments = await tx.enrollment.findMany({
        where: {
          schoolId,
          academicYearId: query.academicYearId,
          status: "active",
          deletedAt: null,
          ...(query.sectionId ? { sectionId: query.sectionId } : {}),
          ...(scope.mode === "teacher" ? { sectionId: { in: [...scope.allowedSectionIds] } } : {}),
          ...(scope.mode === "student_scoped"
            ? { studentId: { in: [...scope.allowedStudentIds] } }
            : {}),
        },
        include: {
          student: {
            select: { id: true, admissionNumber: true, firstName: true, lastName: true },
          },
        },
        orderBy: { student: { admissionNumber: "asc" } },
      });

      const studentIds = enrollments.map((e) => e.student.id);
      if (studentIds.length === 0) return [];

      const records = await tx.attendanceRecord.findMany({
        where: {
          schoolId,
          academicYearId: query.academicYearId,
          studentId: { in: studentIds },
          periodId: authPeriod.periodId,
          attendanceDate: { gte: start, lte: end },
        },
        select: { studentId: true, status: true },
      });

      const countsByStudent = new Map<
        string,
        { present: number; absent: number; late: number; leave: number }
      >();
      for (const r of records) {
        const entry = countsByStudent.get(r.studentId) ?? {
          present: 0,
          absent: 0,
          late: 0,
          leave: 0,
        };
        if (r.status === "present") entry.present += 1;
        else if (r.status === "absent") entry.absent += 1;
        else if (r.status === "late") entry.late += 1;
        else if (r.status === "leave") entry.leave += 1;
        countsByStudent.set(r.studentId, entry);
      }

      return enrollments.map((e) => {
        const c = countsByStudent.get(e.student.id) ?? {
          present: 0,
          absent: 0,
          late: 0,
          leave: 0,
        };
        const totalMarked = c.present + c.absent + c.late + c.leave;
        const attended = c.present + c.late;
        const attendancePercent =
          totalMarked > 0 ? Math.round((attended / totalMarked) * 10000) / 100 : 0;
        return {
          studentId: e.student.id,
          admissionNumber: e.student.admissionNumber,
          firstName: e.student.firstName,
          lastName: e.student.lastName,
          sectionId: e.sectionId,
          presentCount: c.present,
          absentCount: c.absent,
          lateCount: c.late,
          leaveCount: c.leave,
          totalMarked,
          attendancePercent,
        };
      });
    });
  }

  async getStudentHistory(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    studentId: string,
    query: StudentAttendanceHistoryQueryDto,
  ): Promise<StudentAttendanceHistoryResponseDto> {
    assertUuid(studentId, "Student");

    return this.prisma.withTenant(schoolId, async (tx) => {
      const scope = await this.resolveReadScope(
        tx,
        schoolId,
        actorUserId,
        permissions,
        undefined,
        query.academicYearId,
      );

      if (scope.mode === "student_scoped" && !scope.allowedStudentIds.has(studentId)) {
        throw new ForbiddenException({
          code: ErrorCode.FORBIDDEN,
          message: "You do not have access to this student's attendance history",
        });
      }

      const student = await tx.student.findFirst({
        where: { id: studentId, schoolId, deletedAt: null },
        select: { id: true, admissionNumber: true, firstName: true, lastName: true },
      });
      if (!student) throw new NotFoundException("Student not found");

      if (scope.mode === "teacher") {
        const enrollment = await tx.enrollment.findFirst({
          where: {
            schoolId,
            studentId,
            status: "active",
            deletedAt: null,
            sectionId: { in: [...scope.allowedSectionIds] },
          },
          select: { id: true },
        });
        if (!enrollment) {
          throw new ForbiddenException({
            code: ErrorCode.FORBIDDEN,
            message: "You do not teach this student's section",
          });
        }
      }

      const school = await tx.school.findFirstOrThrow({
        where: { id: schoolId, deletedAt: null },
        select: { attendanceMode: true },
      });

      let targetYearId = query.academicYearId;
      if (!targetYearId) {
        const cur = await tx.academicYear.findFirst({
          where: { schoolId, isCurrent: true, deletedAt: null },
          select: { id: true },
        });
        targetYearId = cur?.id;
      }

      let periodFilter: string | null | undefined;
      if (school.attendanceMode === "daily") {
        periodFilter = null;
      } else if (targetYearId) {
        const auth = await this.resolveAuthoritativePeriodFilter(tx, schoolId, targetYearId);
        periodFilter = auth.periodId;
      }

      const dateFilter = query.month
        ? (() => {
            const r = monthRange(query.month);
            return { gte: r.start, lte: r.end };
          })()
        : query.fromDate || query.toDate
          ? {
              ...(query.fromDate ? { gte: parseDateOnly(query.fromDate) } : {}),
              ...(query.toDate ? { lte: parseDateOnly(query.toDate) } : {}),
            }
          : undefined;

      const records =
        school.attendanceMode === "period" && periodFilter === undefined
          ? []
          : await tx.attendanceRecord.findMany({
              where: {
                schoolId,
                studentId,
                ...(targetYearId ? { academicYearId: targetYearId } : {}),
                ...(periodFilter !== undefined ? { periodId: periodFilter } : {}),
                ...(dateFilter ? { attendanceDate: dateFilter } : {}),
              },
              orderBy: { attendanceDate: "asc" },
              select: {
                attendanceDate: true,
                status: true,
                source: true,
                periodId: true,
              },
            });

      return {
        studentId: student.id,
        admissionNumber: student.admissionNumber,
        firstName: student.firstName,
        lastName: student.lastName,
        attendanceMode: school.attendanceMode as "daily" | "period",
        entries: records.map((r) => ({
          attendanceDate: toDateOnlyString(r.attendanceDate),
          status: r.status as "present" | "absent" | "late" | "leave",
          source: r.source as "manual" | "device",
          periodId: r.periodId,
        })),
      };
    });
  }

  async exportMonthlyReport(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    query: ExportAttendanceQueryDto,
  ): Promise<{ contentType: string; filename: string; buffer: Buffer }> {
    const rows = await this.getMonthlyReport(schoolId, actorUserId, permissions, query);

    if (query.format === "xlsx") {
      const guardCell = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
      const sheetRows: string[][] = [
        [
          "Admission Number",
          "First Name",
          "Last Name",
          "Present",
          "Absent",
          "Late",
          "Leave",
          "Total Marked",
          "Attendance %",
        ],
        ...rows.map((r) => [
          guardCell(r.admissionNumber),
          guardCell(r.firstName),
          guardCell(r.lastName),
          String(r.presentCount),
          String(r.absentCount),
          String(r.lateCount),
          String(r.leaveCount),
          String(r.totalMarked),
          String(r.attendancePercent),
        ]),
      ];
      return {
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        filename: `attendance-${query.month}.xlsx`,
        buffer: buildSimpleXlsxBuffer(sheetRows),
      };
    }

    const header = [
      "Admission Number",
      "First Name",
      "Last Name",
      "Present",
      "Absent",
      "Late",
      "Leave",
      "Total Marked",
      "Attendance %",
    ].join(",");
    const lines = rows.map((r) =>
      [
        sanitizeCsvCell(r.admissionNumber),
        sanitizeCsvCell(r.firstName),
        sanitizeCsvCell(r.lastName),
        String(r.presentCount),
        String(r.absentCount),
        String(r.lateCount),
        String(r.leaveCount),
        String(r.totalMarked),
        String(r.attendancePercent),
      ].join(","),
    );
    const csv = `\uFEFF${[header, ...lines].join("\r\n")}`;
    return {
      contentType: "text/csv; charset=utf-8",
      filename: `attendance-${query.month}.csv`,
      buffer: Buffer.from(csv, "utf8"),
    };
  }

  // =========================================================
  // Biometric / RFID Devices & HMAC Punch Ingestion
  // =========================================================

  private mapDevice(d: {
    id: string;
    schoolId: string;
    name: string;
    location: string | null;
    secondarySecretEnc: string | null;
    isActive: boolean;
    lastSeenAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }): AttendanceDeviceResponseDto {
    return {
      id: d.id,
      schoolId: d.schoolId,
      name: d.name,
      location: d.location,
      hasSecondaryKey: d.secondarySecretEnc !== null,
      isActive: d.isActive,
      lastSeenAt: d.lastSeenAt ? d.lastSeenAt.toISOString() : null,
      createdAt: d.createdAt.toISOString(),
      updatedAt: d.updatedAt.toISOString(),
    };
  }

  async listDevices(schoolId: string): Promise<AttendanceDeviceResponseDto[]> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const devices = await tx.attendanceDevice.findMany({
        where: { schoolId, deletedAt: null },
        orderBy: { createdAt: "desc" },
      });
      return devices.map((d) => this.mapDevice(d));
    });
  }

  async registerDevice(
    schoolId: string,
    actorUserId: string,
    dto: CreateAttendanceDeviceDto,
  ): Promise<CreateAttendanceDeviceResponseDto> {
    const rawSecret = crypto.randomBytes(32).toString("hex");
    const primarySecretEnc = encryptDeviceSecret(rawSecret, this.getDeviceMasterSecret());

    return this.prisma.withTenant(schoolId, async (tx) => {
      const created = await tx.attendanceDevice.create({
        data: {
          schoolId,
          name: dto.name,
          location: dto.location ?? null,
          primarySecretEnc,
          isActive: true,
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ATTENDANCE.DEVICE_REGISTER",
          resource: "ATTENDANCE_DEVICE",
          resourceId: created.id,
          payload: { name: created.name },
        },
      });

      return {
        device: this.mapDevice(created),
        primarySecret: rawSecret,
      };
    });
  }

  async rotateDeviceKey(
    schoolId: string,
    actorUserId: string,
    deviceId: string,
  ): Promise<CreateAttendanceDeviceResponseDto> {
    assertUuid(deviceId, "Attendance device");
    const newSecret = crypto.randomBytes(32).toString("hex");
    const newPrimaryEnc = encryptDeviceSecret(newSecret, this.getDeviceMasterSecret());

    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.attendanceDevice.findFirst({
        where: { id: deviceId, schoolId, deletedAt: null },
      });
      if (!existing) throw new NotFoundException("Attendance device not found");

      const updated = await tx.attendanceDevice.update({
        where: { id: existing.id },
        data: {
          secondarySecretEnc: existing.primarySecretEnc,
          primarySecretEnc: newPrimaryEnc,
        },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ATTENDANCE.DEVICE_KEY_ROTATE",
          resource: "ATTENDANCE_DEVICE",
          resourceId: updated.id,
          payload: { hasSecondaryKey: true },
        },
      });

      return {
        device: this.mapDevice(updated),
        primarySecret: newSecret,
      };
    });
  }

  async revokeSecondaryKey(
    schoolId: string,
    actorUserId: string,
    deviceId: string,
  ): Promise<AttendanceDeviceResponseDto> {
    assertUuid(deviceId, "Attendance device");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.attendanceDevice.findFirst({
        where: { id: deviceId, schoolId, deletedAt: null },
      });
      if (!existing) throw new NotFoundException("Attendance device not found");

      const updated = await tx.attendanceDevice.update({
        where: { id: existing.id },
        data: { secondarySecretEnc: null },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ATTENDANCE.DEVICE_SECONDARY_REVOKE",
          resource: "ATTENDANCE_DEVICE",
          resourceId: updated.id,
          payload: { hasSecondaryKey: false },
        },
      });

      return this.mapDevice(updated);
    });
  }

  async deleteDevice(
    schoolId: string,
    actorUserId: string,
    deviceId: string,
  ): Promise<{ deleted: boolean; id: string }> {
    assertUuid(deviceId, "Attendance device");
    return this.prisma.withTenant(schoolId, async (tx) => {
      const existing = await tx.attendanceDevice.findFirst({
        where: { id: deviceId, schoolId, deletedAt: null },
      });
      if (!existing) throw new NotFoundException("Attendance device not found");

      await tx.attendanceDevice.update({
        where: { id: existing.id },
        data: { isActive: false, deletedAt: new Date() },
      });

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ATTENDANCE.DEVICE_DELETE",
          resource: "ATTENDANCE_DEVICE",
          resourceId: existing.id,
          payload: { deleted: true },
        },
      });

      return { deleted: true, id: existing.id };
    });
  }

  async recordDevicePunch(
    schoolIdHeader: string | undefined,
    deviceIdHeader: string | undefined,
    timestampHeader: string | undefined,
    signatureHeader: string | undefined,
    rawBody: string,
    dto: DevicePunchDto,
  ): Promise<DevicePunchResponseDto> {
    if (
      !schoolIdHeader ||
      !UUID_REGEX.test(schoolIdHeader) ||
      !deviceIdHeader ||
      !UUID_REGEX.test(deviceIdHeader) ||
      !timestampHeader ||
      !signatureHeader
    ) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Missing or invalid device authentication headers",
      });
    }

    const tsSeconds = Number(timestampHeader);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > 300) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Device request timestamp is outside the 5-minute replay window",
      });
    }

    return this.prisma.withTenant(schoolIdHeader, async (tx) => {
      const device = await tx.attendanceDevice.findFirst({
        where: { id: deviceIdHeader, schoolId: schoolIdHeader, isActive: true, deletedAt: null },
      });
      if (!device) {
        throw new UnauthorizedException({
          code: ErrorCode.UNAUTHORIZED,
          message: "Unknown or inactive attendance device",
        });
      }

      const master = this.getDeviceMasterSecret();
      const primarySecret = decryptDeviceSecret(device.primarySecretEnc, master);
      const secondarySecret = device.secondarySecretEnc
        ? decryptDeviceSecret(device.secondarySecretEnc, master)
        : null;

      const validPrimary = verifyDeviceHmacSignature(
        primarySecret,
        timestampHeader,
        rawBody,
        signatureHeader,
      );
      const validSecondary = secondarySecret
        ? verifyDeviceHmacSignature(secondarySecret, timestampHeader, rawBody, signatureHeader)
        : false;

      if (!validPrimary && !validSecondary) {
        throw new UnauthorizedException({
          code: ErrorCode.UNAUTHORIZED,
          message: "Invalid device HMAC signature",
        });
      }

      await tx.attendanceDevice.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });

      const existingPunch = await tx.attendanceDevicePunch.findFirst({
        where: {
          schoolId: schoolIdHeader,
          deviceId: device.id,
          idempotencyKey: dto.idempotencyKey,
        },
      });
      if (existingPunch) {
        return {
          deduplicated: true,
          punchId: existingPunch.id,
          studentId: existingPunch.studentId,
          attendanceDate: toDateOnlyString(existingPunch.attendanceDate),
          status: existingPunch.status as "present" | "late",
        };
      }

      const student = await tx.student.findFirst({
        where: {
          schoolId: schoolIdHeader,
          admissionNumber: dto.admissionNumber,
          deletedAt: null,
        },
        select: { id: true },
      });
      if (!student) {
        throw new NotFoundException("Student not found for admissionNumber");
      }

      const punchedAt = new Date(dto.punchedAt);
      const attendanceDateStr = toDateOnlyString(punchedAt);
      const attendanceDate = parseDateOnly(attendanceDateStr);

      const enrollment = await tx.enrollment.findFirst({
        where: {
          schoolId: schoolIdHeader,
          studentId: student.id,
          status: "active",
          deletedAt: null,
          academicYear: {
            deletedAt: null,
            startDate: { lte: attendanceDate },
            endDate: { gte: attendanceDate },
          },
        },
        select: { academicYearId: true, sectionId: true },
      });
      if (!enrollment) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "Student has no active enrollment covering the punch date",
        });
      }

      let punchId: string;
      try {
        const createdPunch = await tx.attendanceDevicePunch.create({
          data: {
            schoolId: schoolIdHeader,
            deviceId: device.id,
            idempotencyKey: dto.idempotencyKey,
            studentId: student.id,
            punchedAt,
            attendanceDate,
            status: dto.status,
          },
        });
        punchId = createdPunch.id;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          const replay = await tx.attendanceDevicePunch.findFirstOrThrow({
            where: {
              schoolId: schoolIdHeader,
              deviceId: device.id,
              idempotencyKey: dto.idempotencyKey,
            },
          });
          return {
            deduplicated: true,
            punchId: replay.id,
            studentId: replay.studentId,
            attendanceDate: toDateOnlyString(replay.attendanceDate),
            status: replay.status as "present" | "late",
          };
        }
        throw err;
      }

      const authPeriod = await this.resolveAuthoritativePeriodFilter(
        tx,
        schoolIdHeader,
        enrollment.academicYearId,
      );

      if (authPeriod.mode === "daily") {
        await tx.$executeRaw`
          INSERT INTO attendance_records (
            id, school_id, academic_year_id, section_id, student_id, period_id,
            attendance_date, status, source, marked_by_user_id, created_at, updated_at
          )
          VALUES (
            gen_random_uuid(), ${schoolIdHeader}::uuid, ${enrollment.academicYearId}::uuid,
            ${enrollment.sectionId}::uuid, ${student.id}::uuid, NULL,
            ${attendanceDate}::date, ${dto.status}, 'device', NULL, NOW(), NOW()
          )
          ON CONFLICT (school_id, student_id, attendance_date) WHERE period_id IS NULL
          DO NOTHING
        `;
      } else if (authPeriod.periodId) {
        await tx.$executeRaw`
          INSERT INTO attendance_records (
            id, school_id, academic_year_id, section_id, student_id, period_id,
            attendance_date, status, source, marked_by_user_id, created_at, updated_at
          )
          VALUES (
            gen_random_uuid(), ${schoolIdHeader}::uuid, ${enrollment.academicYearId}::uuid,
            ${enrollment.sectionId}::uuid, ${student.id}::uuid, ${authPeriod.periodId}::uuid,
            ${attendanceDate}::date, ${dto.status}, 'device', NULL, NOW(), NOW()
          )
          ON CONFLICT (school_id, student_id, attendance_date, period_id) WHERE period_id IS NOT NULL
          DO NOTHING
        `;
      }

      return {
        deduplicated: false,
        punchId,
        studentId: student.id,
        attendanceDate: attendanceDateStr,
        status: dto.status,
      };
    });
  }
}
