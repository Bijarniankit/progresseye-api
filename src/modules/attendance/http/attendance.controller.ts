import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuditExempt, AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import { Public } from "../../../common/decorators/public.decorator";
import { RequirePermission } from "../../../common/decorators/require-permission.decorator";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { RoleService } from "../../identity/application/role.service";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { AttendanceService } from "../application/attendance.service";
import {
  AttendanceDeviceResponseDto,
  AttendanceRecordResponseDto,
  AttendanceSettingsResponseDto,
  BulkMarkAttendanceDto,
  BulkMarkAttendanceResponseDto,
  BulkMarkAttendanceSchema,
  CreateAttendanceDeviceDto,
  CreateAttendanceDeviceResponseDto,
  CreateAttendanceDeviceSchema,
  DevicePunchDto,
  DevicePunchResponseDto,
  DevicePunchSchema,
  ExportAttendanceQueryDto,
  ExportAttendanceQuerySchema,
  ListAttendanceRecordsQueryDto,
  ListAttendanceRecordsQuerySchema,
  MonthlyAttendanceReportQueryDto,
  MonthlyAttendanceReportQuerySchema,
  MonthlyAttendanceStudentSummaryDto,
  SetStudentDeviceCardDto,
  SetStudentDeviceCardSchema,
  StudentAttendanceHistoryQueryDto,
  StudentAttendanceHistoryQuerySchema,
  StudentAttendanceHistoryResponseDto,
  StudentDeviceCardResponseDto,
  UpdateAttendanceSettingsDto,
  UpdateAttendanceSettingsSchema,
} from "../dto/attendance.dto";

interface AuthenticatedRequest extends FastifyRequest {
  user: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@ApiTags("Attendance")
@ApiBearerAuth()
@Controller("attendance")
@UseGuards(JwtAuthGuard, PoliciesGuard)
export class AttendanceController {
  constructor(
    private readonly attendanceService: AttendanceService,
    private readonly roleService: RoleService,
  ) {}

  // =========================================================
  // Settings
  // =========================================================

  @Get("settings")
  @RequirePermission("attendance.record.read")
  @ApiOperation({ summary: "Get school attendance mode (daily or period)" })
  @ApiResponse({ status: 200, type: AttendanceSettingsResponseDto })
  async getSettings(@Req() req: AuthenticatedRequest): Promise<AttendanceSettingsResponseDto> {
    return this.attendanceService.getSettings(req.user.schoolId);
  }

  @Put("settings")
  @RequirePermission("attendance.override.manage")
  @AuditHandledInTransaction("AttendanceService writes settings change to audit_logs")
  @ApiOperation({ summary: "Update school attendance mode (daily or period)" })
  @ApiResponse({ status: 200, type: AttendanceSettingsResponseDto })
  async updateSettings(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(UpdateAttendanceSettingsSchema)) dto: UpdateAttendanceSettingsDto,
  ): Promise<AttendanceSettingsResponseDto> {
    return this.attendanceService.updateSettings(req.user.schoolId, req.user.userId, dto);
  }

  // =========================================================
  // Marking & Records
  // =========================================================

  @Post("records/bulk")
  @RequirePermission("attendance.record.write")
  @AuditHandledInTransaction("AttendanceService writes bulk marking/override to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Bulk mark or update attendance for a section and date" })
  @ApiResponse({ status: 200, type: BulkMarkAttendanceResponseDto })
  async bulkMark(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(BulkMarkAttendanceSchema)) dto: BulkMarkAttendanceDto,
  ): Promise<BulkMarkAttendanceResponseDto> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    return this.attendanceService.bulkMark(req.user.schoolId, req.user.userId, perms, dto);
  }

  @Get("records")
  @RequirePermission("attendance.record.read")
  @ApiOperation({ summary: "List attendance records (role-scoped)" })
  @ApiResponse({ status: 200, type: [AttendanceRecordResponseDto] })
  async listRecords(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListAttendanceRecordsQuerySchema))
    query: ListAttendanceRecordsQueryDto,
  ): Promise<AttendanceRecordResponseDto[]> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    return this.attendanceService.listRecords(req.user.schoolId, req.user.userId, perms, query);
  }

  // =========================================================
  // Reports & Exports
  // =========================================================

  @Get("reports/monthly")
  @RequirePermission("attendance.record.read")
  @ApiOperation({ summary: "Get monthly attendance summary per student" })
  @ApiResponse({ status: 200, type: [MonthlyAttendanceStudentSummaryDto] })
  async getMonthlyReport(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(MonthlyAttendanceReportQuerySchema))
    query: MonthlyAttendanceReportQueryDto,
  ): Promise<MonthlyAttendanceStudentSummaryDto[]> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    return this.attendanceService.getMonthlyReport(
      req.user.schoolId,
      req.user.userId,
      perms,
      query,
    );
  }

  @Get("reports/student/:studentId")
  @RequirePermission("attendance.record.read")
  @ApiOperation({ summary: "Get attendance history/calendar for a single student" })
  @ApiResponse({ status: 200, type: StudentAttendanceHistoryResponseDto })
  async getStudentHistory(
    @Req() req: AuthenticatedRequest,
    @Param("studentId") studentId: string,
    @Query(new ZodValidationPipe(StudentAttendanceHistoryQuerySchema))
    query: StudentAttendanceHistoryQueryDto,
  ): Promise<StudentAttendanceHistoryResponseDto> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    return this.attendanceService.getStudentHistory(
      req.user.schoolId,
      req.user.userId,
      perms,
      studentId,
      query,
    );
  }

  @Get("reports/export")
  @RequirePermission("attendance.record.read")
  @ApiOperation({ summary: "Export monthly attendance summary as CSV or XLSX" })
  async exportMonthlyReport(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ExportAttendanceQuerySchema)) query: ExportAttendanceQueryDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    const result = await this.attendanceService.exportMonthlyReport(
      req.user.schoolId,
      req.user.userId,
      perms,
      query,
    );
    reply
      .header("Content-Type", result.contentType)
      .header("Content-Disposition", `attachment; filename="${result.filename}"`)
      .send(result.buffer);
  }

  // =========================================================
  // Devices & HMAC Punch Ingestion
  // =========================================================

  @Get("devices")
  @RequirePermission("attendance.override.manage")
  @ApiOperation({ summary: "List registered attendance devices" })
  @ApiResponse({ status: 200, type: [AttendanceDeviceResponseDto] })
  async listDevices(@Req() req: AuthenticatedRequest): Promise<AttendanceDeviceResponseDto[]> {
    return this.attendanceService.listDevices(req.user.schoolId);
  }

  @Post("devices")
  @RequirePermission("attendance.override.manage")
  @AuditHandledInTransaction("AttendanceService writes device registration to audit_logs")
  @ApiOperation({ summary: "Register a new attendance device and issue its primary HMAC key" })
  @ApiResponse({ status: 201, type: CreateAttendanceDeviceResponseDto })
  async registerDevice(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateAttendanceDeviceSchema)) dto: CreateAttendanceDeviceDto,
  ): Promise<CreateAttendanceDeviceResponseDto> {
    return this.attendanceService.registerDevice(req.user.schoolId, req.user.userId, dto);
  }

  @Post("devices/:id/rotate-key")
  @RequirePermission("attendance.override.manage")
  @AuditHandledInTransaction("AttendanceService writes device key rotation to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Rotate device HMAC key (keeps previous key as secondary during grace)",
  })
  @ApiResponse({ status: 200, type: CreateAttendanceDeviceResponseDto })
  async rotateDeviceKey(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<CreateAttendanceDeviceResponseDto> {
    return this.attendanceService.rotateDeviceKey(req.user.schoolId, req.user.userId, id);
  }

  @Post("devices/:id/revoke-secondary-key")
  @RequirePermission("attendance.override.manage")
  @AuditHandledInTransaction("AttendanceService writes secondary key revocation to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Revoke secondary device HMAC key after rotation completes" })
  @ApiResponse({ status: 200, type: AttendanceDeviceResponseDto })
  async revokeSecondaryKey(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AttendanceDeviceResponseDto> {
    return this.attendanceService.revokeSecondaryKey(req.user.schoolId, req.user.userId, id);
  }

  @Delete("devices/:id")
  @RequirePermission("attendance.override.manage")
  @AuditHandledInTransaction("AttendanceService writes device deletion to audit_logs")
  @ApiOperation({ summary: "Deactivate and soft-delete an attendance device" })
  async deleteDevice(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<{ deleted: boolean; id: string }> {
    return this.attendanceService.deleteDevice(req.user.schoolId, req.user.userId, id);
  }

  @Put("students/:studentId/device-card")
  @RequirePermission("people.student.write")
  @AuditHandledInTransaction("AttendanceService writes student device card update to audit_logs")
  @ApiOperation({ summary: "Set or clear a student's biometric/RFID device card ID" })
  @ApiResponse({ status: 200, type: StudentDeviceCardResponseDto })
  async setStudentDeviceCard(
    @Req() req: AuthenticatedRequest,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(SetStudentDeviceCardSchema)) dto: SetStudentDeviceCardDto,
  ): Promise<StudentDeviceCardResponseDto> {
    return this.attendanceService.setStudentDeviceCard(
      req.user.schoolId,
      req.user.userId,
      studentId,
      dto,
    );
  }
}

@ApiTags("Attendance Devices")
@Controller("attendance/devices")
export class AttendanceDevicePunchController {
  constructor(private readonly attendanceService: AttendanceService) {}

  @Post("punch")
  @Public("Device HMAC-SHA256 authenticated punch ingestion endpoint")
  @AuditExempt("Machine-to-machine device punch logged in attendance_device_punches")
  @Throttle({ default: { limit: 1800, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Ingest an idempotent biometric/RFID attendance punch via HMAC auth" })
  @ApiResponse({ status: 200, type: DevicePunchResponseDto })
  async recordDevicePunch(
    @Req() req: FastifyRequest,
    @Body(new ZodValidationPipe(DevicePunchSchema)) dto: DevicePunchDto,
  ): Promise<DevicePunchResponseDto> {
    const schoolIdHeader = req.headers["x-school-id"] as string | undefined;
    const deviceIdHeader = req.headers["x-device-id"] as string | undefined;
    const timestampHeader = req.headers["x-device-timestamp"] as string | undefined;
    const signatureHeader = req.headers["x-device-signature"] as string | undefined;
    const rawBody =
      (req as { rawBody?: Buffer }).rawBody?.toString("utf8") ?? JSON.stringify(req.body ?? {});

    return this.attendanceService.recordDevicePunch(
      schoolIdHeader,
      deviceIdHeader,
      timestampHeader,
      signatureHeader,
      rawBody,
      dto,
      req.ip,
    );
  }
}
