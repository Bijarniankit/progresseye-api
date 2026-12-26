import * as crypto from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { ThrottlerException } from "@nestjs/throttler";
import { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { RedisService } from "../../../infra/redis/redis.service";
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
  SetStudentDeviceCardDto,
  StudentAttendanceHistoryQueryDto,
  StudentAttendanceHistoryResponseDto,
  StudentDeviceCardResponseDto,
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

export function getTodayIstDateOnly(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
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
    private readonly redisService?: RedisService,
  ) {}

  private getDeviceMasterSecret(): string {
    return this.config.get("DEVICE_KEY_ENC_KEY");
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

  private async assertTeacherCanMark(
    tx: Prisma.TransactionClient,
    schoolId: string,
    actorUserId: string,
    attendanceMode: "daily" | "period",
    sectionId: string,
    classTeacherUserId: string | null,
    attendanceDateStr: string,
    periodId: string | null,
  ): Promise<void> {
    const targetDate = parseDateOnly(attendanceDateStr);
    const dayOfWeek = getIsoDayOfWeek(attendanceDateStr);
    const ownStaff = await tx.staffProfile.findFirst({
      where: { schoolId, userId: actorUserId, deletedAt: null },
      select: { id: true },
    });

    if (attendanceMode === "daily") {
      if (classTeacherUserId === actorUserId) {
        return;
      }
      if (ownStaff) {
        const sub = await tx.timetableSubstitution.findFirst({
          where: {
            schoolId,
            substituteStaffId: ownStaff.id,
            status: "assigned",
            substituteDate: targetDate,
            slot: { sectionId, deletedAt: null },
          },
          select: { id: true },
        });
        if (sub) return;
      }
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Only the class teacher or an assigned substitute can mark daily attendance",
      });
    }

    // Period mode: ONLY that period's slot teacher or that period's substitute
    if (ownStaff && periodId) {
      const slot = await tx.timetableSlot.findFirst({
        where: {
          schoolId,
          sectionId,
          periodId,
          teacherStaffId: ownStaff.id,
          dayOfWeek,
          effectiveFrom: { lte: targetDate },
          effectiveTo: { gte: targetDate },
          deletedAt: null,
        },
        select: { id: true },
      });
      if (slot) return;

      const sub = await tx.timetableSubstitution.findFirst({
        where: {
          schoolId,
          substituteStaffId: ownStaff.id,
          periodId,
          status: "assigned",
          substituteDate: targetDate,
          slot: { sectionId, deletedAt: null },
        },
        select: { id: true },
      });
      if (sub) return;
    }

    throw new ForbiddenException({
      code: ErrorCode.FORBIDDEN,
      message: "Only this period's assigned teacher or substitute can mark period attendance",
    });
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
        targetDateStr ?? getTodayIstDateOnly(),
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
  // Bulk Marking, Versioning, Idempotency & Outbox
  // =========================================================

  async bulkMark(
    schoolId: string,
    actorUserId: string,
    permissions: string[],
    dto: BulkMarkAttendanceDto,
  ): Promise<BulkMarkAttendanceResponseDto> {
    const todayIst = getTodayIstDateOnly();
    if (dto.attendanceDate > todayIst) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Cannot mark or edit attendance for a future date",
      });
    }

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
          select: { id: true, academicYearId: true, classTeacherUserId: true },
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

      const mode = school.attendanceMode as "daily" | "period";
      if (mode === "daily" && dto.periodId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: "periodId must not be provided when school attendance_mode is 'daily'",
        });
      }
      if (mode === "period") {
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

      const periodId = mode === "period" ? (dto.periodId ?? null) : null;
      const roleSlugs = userRoles.map((r) => r.role.slug);
      const hasOverride =
        roleSlugs.includes("principal") || permissions.includes("attendance.override.manage");

      if (!hasOverride) {
        if (dto.attendanceDate !== todayIst) {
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
        await this.assertTeacherCanMark(
          tx,
          schoolId,
          actorUserId,
          mode,
          dto.sectionId,
          section.classTeacherUserId,
          dto.attendanceDate,
          periodId,
        );
      } else if (dto.attendanceDate !== todayIst) {
        if (!dto.overrideReason || dto.overrideReason.trim().length < 3) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: "overrideReason is required when editing past attendance",
          });
        }
      }

      // Deduplicate entries by studentId (last wins) and sort deterministically for lock ordering
      const entryMap = new Map<
        string,
        { status: string; expectedVersion: number | null; remarks: string | null }
      >();
      for (const e of dto.entries) {
        entryMap.set(e.studentId, {
          status: e.status,
          expectedVersion: e.expectedVersion,
          remarks: e.remarks ?? null,
        });
      }
      const studentIds = [...entryMap.keys()].sort();

      // Verify active enrollments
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

      // Idempotency via clientRequestId + canonical requestHash
      const canonicalPayload = JSON.stringify({
        actorUserId,
        academicYearId: dto.academicYearId,
        sectionId: dto.sectionId,
        attendanceDate: dto.attendanceDate,
        periodId,
        entries: studentIds.map((id) => {
          const e = entryMap.get(id)!;
          return {
            studentId: id,
            status: e.status,
            expectedVersion: e.expectedVersion,
            remarks: e.remarks,
          };
        }),
      });
      const requestHash = crypto
        .createHash("sha256")
        .update(canonicalPayload, "utf8")
        .digest("hex");

      const insertedReq = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO attendance_bulk_requests (
          id, school_id, client_request_id, actor_user_id, request_hash,
          section_id, attendance_date, period_id,
          marked_count, absent_outbox_count, created_at
        )
        VALUES (
          gen_random_uuid(), ${schoolId}::uuid, ${dto.clientRequestId}::uuid,
          ${actorUserId}::uuid, ${requestHash},
          ${dto.sectionId}::uuid, ${attendanceDate}::date, ${periodId}::uuid,
          ${studentIds.length}, 0, NOW()
        )
        ON CONFLICT (school_id, client_request_id) DO NOTHING
        RETURNING id
      `;

      if (insertedReq.length === 0 || !insertedReq[0]) {
        const existingReq = await tx.attendanceBulkRequest.findFirstOrThrow({
          where: { schoolId, clientRequestId: dto.clientRequestId },
        });
        if (existingReq.actorUserId !== actorUserId || existingReq.requestHash !== requestHash) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "clientRequestId was already used with a different request payload or user",
          });
        }
        const existingRecords = await tx.attendanceRecord.findMany({
          where: {
            schoolId,
            sectionId: dto.sectionId,
            attendanceDate,
            periodId,
            studentId: { in: studentIds },
          },
          include: {
            student: { select: { admissionNumber: true, firstName: true, lastName: true } },
          },
          orderBy: { student: { admissionNumber: "asc" } },
        });
        return {
          deduplicated: true,
          markedCount: existingReq.markedCount,
          absentOutboxCount: 0,
          records: existingRecords.map((r) => this.mapRecordRow(r)),
        };
      }

      // Serialize concurrent first-time markings on the same (school, section, date)
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`${schoolId}:${dto.sectionId}:${dto.attendanceDate}`}))
      `;

      // Lock existing attendance_records rows for these students in sorted order
      const existingLocked =
        periodId === null
          ? await tx.$queryRaw<
              Array<{ id: string; student_id: string; version: number; status: string }>
            >`
              SELECT id, student_id, version, status
              FROM attendance_records
              WHERE school_id = ${schoolId}::uuid
                AND attendance_date = ${attendanceDate}::date
                AND period_id IS NULL
                AND student_id = ANY(${studentIds}::uuid[])
              ORDER BY student_id ASC
              FOR UPDATE
            `
          : await tx.$queryRaw<
              Array<{ id: string; student_id: string; version: number; status: string }>
            >`
              SELECT id, student_id, version, status
              FROM attendance_records
              WHERE school_id = ${schoolId}::uuid
                AND attendance_date = ${attendanceDate}::date
                AND period_id = ${periodId}::uuid
                AND student_id = ANY(${studentIds}::uuid[])
              ORDER BY student_id ASC
              FOR UPDATE
            `;

      const existingByStudent = new Map(existingLocked.map((r) => [r.student_id, r]));

      // Check expectedVersion per student (null = unmarked)
      for (const studentId of studentIds) {
        const entry = entryMap.get(studentId)!;
        const current = existingByStudent.get(studentId);
        if (entry.expectedVersion === null) {
          if (current) {
            throw new ConflictException({
              code: ErrorCode.CONFLICT,
              message: "Attendance record already exists for one or more students (stale version)",
            });
          }
        } else if (!current || current.version !== entry.expectedVersion) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Attendance record was modified concurrently (stale version)",
          });
        }
      }

      // Only daily mode or Period 1 in period mode may create, cancel, or correct absence events
      let isAuthoritativeForAbsence = mode === "daily";
      if (mode === "period") {
        const authPeriod = await this.resolveAuthoritativePeriodFilter(
          tx,
          schoolId,
          dto.academicYearId,
        );
        isAuthoritativeForAbsence = periodId !== null && periodId === authPeriod.periodId;
      }

      const overrideReason =
        hasOverride && dto.attendanceDate !== todayIst
          ? (dto.overrideReason?.trim() ?? null)
          : null;
      let absentOutboxCount = 0;

      for (const studentId of studentIds) {
        const val = entryMap.get(studentId)!;
        const current = existingByStudent.get(studentId);

        if (!current) {
          await tx.$executeRaw`
            INSERT INTO attendance_records (
              id, school_id, academic_year_id, section_id, student_id, period_id,
              attendance_date, status, source, marked_by_user_id, override_reason, remarks,
              version, created_at, updated_at
            )
            VALUES (
              gen_random_uuid(), ${schoolId}::uuid, ${dto.academicYearId}::uuid, ${dto.sectionId}::uuid,
              ${studentId}::uuid, ${periodId}::uuid, ${attendanceDate}::date, ${val.status}, 'manual',
              ${actorUserId}::uuid, ${overrideReason}, ${val.remarks}, 1, NOW(), NOW()
            )
          `;
        } else {
          await tx.$executeRaw`
            UPDATE attendance_records
            SET status = ${val.status},
                source = 'manual',
                marked_by_user_id = ${actorUserId}::uuid,
                override_reason = ${overrideReason},
                remarks = ${val.remarks},
                version = version + 1,
                updated_at = NOW()
            WHERE school_id = ${schoolId}::uuid
              AND id = ${current.id}::uuid
              AND attendance_date = ${attendanceDate}::date
          `;
        }

        if (!isAuthoritativeForAbsence) {
          continue;
        }

        // Decide from the LATEST non-cancelled outbox event for that student and day
        const absentDedupeKey = `absent:${studentId}:${dto.attendanceDate}`;
        const correctedDedupeKey = `corrected:${studentId}:${dto.attendanceDate}`;
        const latestEvent = await tx.outboxEvent.findFirst({
          where: {
            schoolId,
            dedupeKey: { in: [absentDedupeKey, correctedDedupeKey] },
            status: { in: ["PENDING", "PROCESSED"] },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, eventType: true, status: true },
        });

        if (val.status === "absent") {
          if (!latestEvent) {
            await tx.outboxEvent.create({
              data: {
                schoolId,
                eventType: "ATTENDANCE.STUDENT_ABSENT",
                dedupeKey: absentDedupeKey,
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
          } else if (latestEvent.eventType === "ATTENDANCE.STUDENT_ABSENCE_CORRECTED") {
            if (latestEvent.status === "PENDING") {
              await tx.outboxEvent.update({
                where: { id: latestEvent.id },
                data: { status: "CANCELLED" },
              });
            } else {
              await tx.outboxEvent.create({
                data: {
                  schoolId,
                  eventType: "ATTENDANCE.STUDENT_ABSENT",
                  dedupeKey: absentDedupeKey,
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
        } else if (latestEvent && latestEvent.eventType === "ATTENDANCE.STUDENT_ABSENT") {
          if (latestEvent.status === "PENDING") {
            await tx.outboxEvent.update({
              where: { id: latestEvent.id },
              data: { status: "CANCELLED" },
            });
          } else {
            await tx.outboxEvent.create({
              data: {
                schoolId,
                eventType: "ATTENDANCE.STUDENT_ABSENCE_CORRECTED",
                dedupeKey: correctedDedupeKey,
                payload: {
                  schoolId,
                  studentId,
                  sectionId: dto.sectionId,
                  academicYearId: dto.academicYearId,
                  attendanceDate: dto.attendanceDate,
                  newStatus: val.status,
                },
                status: "PENDING",
              },
            });
          }
        }
      }

      await tx.attendanceBulkRequest.update({
        where: { id: insertedReq[0].id },
        data: { absentOutboxCount },
      });

      // Keep free-text overrideReason out of audit payload
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action:
            hasOverride && dto.attendanceDate !== todayIst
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
            hasOverrideReason: overrideReason !== null,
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
        deduplicated: false,
        markedCount: savedRows.length,
        absentOutboxCount,
        records: savedRows.map((r) => this.mapRecordRow(r)),
      };
    });
  }

  private mapRecordRow(r: {
    id: string;
    schoolId: string;
    academicYearId: string;
    sectionId: string;
    studentId: string;
    periodId: string | null;
    attendanceDate: Date;
    status: string;
    source: string;
    markedByUserId: string | null;
    overrideReason: string | null;
    remarks: string | null;
    version: number;
    createdAt: Date;
    updatedAt: Date;
    student: { admissionNumber: string; firstName: string; lastName: string };
  }): AttendanceRecordResponseDto {
    return {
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
      version: r.version,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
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

      return rows.map((r) => this.mapRecordRow(r));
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
  // Student Device Card Mapping
  // =========================================================

  async setStudentDeviceCard(
    schoolId: string,
    actorUserId: string,
    studentId: string,
    dto: SetStudentDeviceCardDto,
  ): Promise<StudentDeviceCardResponseDto> {
    assertUuid(studentId, "Student");
    try {
      return await this.prisma.withTenant(schoolId, async (tx) => {
        const student = await tx.student.findFirst({
          where: { id: studentId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!student) {
          throw new NotFoundException("Student not found");
        }

        const updated = await tx.student.update({
          where: { id: student.id },
          data: { deviceCardId: dto.deviceCardId },
          select: { id: true, deviceCardId: true },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "ATTENDANCE.STUDENT_DEVICE_CARD_UPDATE",
            resource: "STUDENT",
            resourceId: updated.id,
            payload: { action: updated.deviceCardId ? "set" : "cleared" },
          },
        });

        return {
          studentId: updated.id,
          deviceCardId: updated.deviceCardId,
        };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Device card ID is already assigned to another student",
        });
      }
      throw err;
    }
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

  private async checkRedisFixedWindow(
    key: string,
    limit: number,
    increment: boolean,
  ): Promise<void> {
    const client = this.redisService?.getClient();
    if (!client || client.status !== "ready") return;
    if (increment) {
      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, 60);
      }
      if (count > limit) {
        throw new ThrottlerException();
      }
    } else {
      const raw = await client.get(key);
      if (raw !== null && Number(raw) >= limit) {
        throw new ThrottlerException();
      }
    }
  }

  async recordDevicePunch(
    schoolIdHeader: string | undefined,
    deviceIdHeader: string | undefined,
    timestampHeader: string | undefined,
    signatureHeader: string | undefined,
    rawBody: string,
    dto: DevicePunchDto,
    clientIp = "unknown",
  ): Promise<DevicePunchResponseDto> {
    const minuteBucket = Math.floor(Date.now() / 60000);
    const ipFailKey = `attendance:punch:ip-fail:${clientIp}:${minuteBucket}`;
    await this.checkRedisFixedWindow(ipFailKey, 30, false);

    if (
      !schoolIdHeader ||
      !UUID_REGEX.test(schoolIdHeader) ||
      !deviceIdHeader ||
      !UUID_REGEX.test(deviceIdHeader) ||
      !timestampHeader ||
      !signatureHeader
    ) {
      await this.checkRedisFixedWindow(ipFailKey, 30, true);
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: "Missing or invalid device authentication headers",
      });
    }

    const tsSeconds = Number(timestampHeader);
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > 300) {
      await this.checkRedisFixedWindow(ipFailKey, 30, true);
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
        await this.checkRedisFixedWindow(ipFailKey, 30, true);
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
        await this.checkRedisFixedWindow(ipFailKey, 30, true);
        throw new UnauthorizedException({
          code: ErrorCode.UNAUTHORIZED,
          message: "Invalid device HMAC signature",
        });
      }

      // Per authenticated device rate limit: 600 punches/min (devices behind same school NAT IP do not starve each other)
      const deviceLimitKey = `attendance:punch:device:${device.id}:${minuteBucket}`;
      await this.checkRedisFixedWindow(deviceLimitKey, 600, true);

      await tx.attendanceDevice.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date() },
      });

      const punchedAt = new Date(dto.punchedAt);
      const student = await tx.student.findFirst({
        where: {
          schoolId: schoolIdHeader,
          deviceCardId: dto.deviceUserId,
          deletedAt: null,
        },
        select: { id: true },
      });

      if (!student) {
        const insertedUnknown = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO attendance_device_unknown_punches (
            id, school_id, device_id, idempotency_key, device_user_id, punched_at, created_at
          )
          VALUES (
            gen_random_uuid(), ${schoolIdHeader}::uuid, ${device.id}::uuid,
            ${dto.idempotencyKey}, ${dto.deviceUserId}, ${punchedAt}::timestamp, NOW()
          )
          ON CONFLICT (school_id, device_id, idempotency_key) DO NOTHING
          RETURNING id
        `;
        return {
          deduplicated: insertedUnknown.length === 0,
          recorded: false,
          unknownDeviceUserId: true,
          punchId: null,
          studentId: null,
          attendanceDate: null,
          status: null,
        };
      }

      const attendanceDateStr = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
      }).format(punchedAt);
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

      // ON CONFLICT DO NOTHING avoids aborting the Postgres transaction on concurrent duplicates
      const insertedPunch = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO attendance_device_punches (
          id, school_id, device_id, idempotency_key, student_id, punched_at, attendance_date, status, created_at
        )
        VALUES (
          gen_random_uuid(), ${schoolIdHeader}::uuid, ${device.id}::uuid,
          ${dto.idempotencyKey}, ${student.id}::uuid, ${punchedAt}::timestamp,
          ${attendanceDate}::date, 'present', NOW()
        )
        ON CONFLICT (school_id, device_id, idempotency_key) DO NOTHING
        RETURNING id
      `;

      if (insertedPunch.length === 0 || !insertedPunch[0]) {
        const replay = await tx.attendanceDevicePunch.findFirstOrThrow({
          where: {
            schoolId: schoolIdHeader,
            deviceId: device.id,
            idempotencyKey: dto.idempotencyKey,
          },
        });
        return {
          deduplicated: true,
          recorded: true,
          unknownDeviceUserId: false,
          punchId: replay.id,
          studentId: replay.studentId,
          attendanceDate: toDateOnlyString(replay.attendanceDate),
          status: "present",
        };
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
            attendance_date, status, source, marked_by_user_id, version, created_at, updated_at
          )
          VALUES (
            gen_random_uuid(), ${schoolIdHeader}::uuid, ${enrollment.academicYearId}::uuid,
            ${enrollment.sectionId}::uuid, ${student.id}::uuid, NULL,
            ${attendanceDate}::date, 'present', 'device', NULL, 1, NOW(), NOW()
          )
          ON CONFLICT (school_id, student_id, attendance_date) WHERE period_id IS NULL
          DO NOTHING
        `;
      } else if (authPeriod.periodId) {
        await tx.$executeRaw`
          INSERT INTO attendance_records (
            id, school_id, academic_year_id, section_id, student_id, period_id,
            attendance_date, status, source, marked_by_user_id, version, created_at, updated_at
          )
          VALUES (
            gen_random_uuid(), ${schoolIdHeader}::uuid, ${enrollment.academicYearId}::uuid,
            ${enrollment.sectionId}::uuid, ${student.id}::uuid, ${authPeriod.periodId}::uuid,
            ${attendanceDate}::date, 'present', 'device', NULL, 1, NOW(), NOW()
          )
          ON CONFLICT (school_id, student_id, attendance_date, period_id) WHERE period_id IS NOT NULL
          DO NOTHING
        `;
      }

      return {
        deduplicated: false,
        recorded: true,
        unknownDeviceUserId: false,
        punchId: insertedPunch[0].id,
        studentId: student.id,
        attendanceDate: attendanceDateStr,
        status: "present",
      };
    });
  }
}
