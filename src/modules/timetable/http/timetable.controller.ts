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
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { FastifyRequest } from "fastify";
import { AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import {
  RequireAnyPermission,
  RequirePermission,
} from "../../../common/decorators/require-permission.decorator";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { RoleService } from "../../identity/application/role.service";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { TimetableService } from "../application/timetable.service";
import {
  CreateLeaveRequestDto,
  CreateLeaveRequestSchema,
  CreateSubstitutionDto,
  CreateSubstitutionSchema,
  CreateTimetablePeriodDto,
  CreateTimetablePeriodSchema,
  CreateTimetableRoomDto,
  CreateTimetableRoomSchema,
  CreateTimetableSlotDto,
  CreateTimetableSlotSchema,
  ListLeavesQueryDto,
  ListLeavesQuerySchema,
  ListPeriodsQueryDto,
  ListPeriodsQuerySchema,
  ListRoomsQueryDto,
  ListRoomsQuerySchema,
  ListSubstitutionsQueryDto,
  ListSubstitutionsQuerySchema,
  ListTimetableSlotsQueryDto,
  ListTimetableSlotsQuerySchema,
  ReviewLeaveRequestDto,
  ReviewLeaveRequestSchema,
  TeacherLeaveResponseDto,
  TimetableDeleteResponseDto,
  TimetablePeriodResponseDto,
  TimetableRoomResponseDto,
  TimetableSlotResponseDto,
  TimetableSubstitutionResponseDto,
  UpdateTimetablePeriodDto,
  UpdateTimetablePeriodSchema,
  UpdateTimetableRoomDto,
  UpdateTimetableRoomSchema,
  UpdateTimetableSlotDto,
  UpdateTimetableSlotSchema,
} from "../dto/timetable.dto";

interface AuthenticatedRequest extends FastifyRequest {
  user: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@ApiTags("Timetable")
@ApiBearerAuth()
@Controller("timetable")
@UseGuards(JwtAuthGuard, PoliciesGuard)
export class TimetableController {
  constructor(
    private readonly timetableService: TimetableService,
    private readonly roleService: RoleService,
  ) {}

  // =========================================================
  // Periods
  // =========================================================

  @Get("periods")
  @RequirePermission("timetable.slot.read")
  @ApiOperation({ summary: "List timetable periods for the school" })
  @ApiResponse({ status: 200, type: [TimetablePeriodResponseDto] })
  async listPeriods(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListPeriodsQuerySchema)) query: ListPeriodsQueryDto,
  ): Promise<TimetablePeriodResponseDto[]> {
    return this.timetableService.listPeriods(req.user.schoolId, query);
  }

  @Post("periods")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes period creation to audit_logs")
  @ApiOperation({ summary: "Create a timetable period" })
  @ApiResponse({ status: 201, type: TimetablePeriodResponseDto })
  async createPeriod(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateTimetablePeriodSchema)) dto: CreateTimetablePeriodDto,
  ): Promise<TimetablePeriodResponseDto> {
    return this.timetableService.createPeriod(req.user.schoolId, req.user.userId, dto);
  }

  @Put("periods/:id")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes period update to audit_logs")
  @ApiOperation({ summary: "Update a timetable period" })
  @ApiResponse({ status: 200, type: TimetablePeriodResponseDto })
  async updatePeriod(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateTimetablePeriodSchema)) dto: UpdateTimetablePeriodDto,
  ): Promise<TimetablePeriodResponseDto> {
    return this.timetableService.updatePeriod(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("periods/:id")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes period deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a timetable period" })
  @ApiResponse({ status: 200, type: TimetableDeleteResponseDto })
  async deletePeriod(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<TimetableDeleteResponseDto> {
    return this.timetableService.deletePeriod(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Rooms
  // =========================================================

  @Get("rooms")
  @RequirePermission("timetable.slot.read")
  @ApiOperation({ summary: "List timetable rooms for the school" })
  @ApiResponse({ status: 200, type: [TimetableRoomResponseDto] })
  async listRooms(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListRoomsQuerySchema)) query: ListRoomsQueryDto,
  ): Promise<TimetableRoomResponseDto[]> {
    return this.timetableService.listRooms(req.user.schoolId, query);
  }

  @Post("rooms")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes room creation to audit_logs")
  @ApiOperation({ summary: "Create a timetable room" })
  @ApiResponse({ status: 201, type: TimetableRoomResponseDto })
  async createRoom(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateTimetableRoomSchema)) dto: CreateTimetableRoomDto,
  ): Promise<TimetableRoomResponseDto> {
    return this.timetableService.createRoom(req.user.schoolId, req.user.userId, dto);
  }

  @Put("rooms/:id")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes room update to audit_logs")
  @ApiOperation({ summary: "Update a timetable room" })
  @ApiResponse({ status: 200, type: TimetableRoomResponseDto })
  async updateRoom(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateTimetableRoomSchema)) dto: UpdateTimetableRoomDto,
  ): Promise<TimetableRoomResponseDto> {
    return this.timetableService.updateRoom(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("rooms/:id")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes room deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a timetable room" })
  @ApiResponse({ status: 200, type: TimetableDeleteResponseDto })
  async deleteRoom(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<TimetableDeleteResponseDto> {
    return this.timetableService.deleteRoom(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Slots
  // =========================================================

  @Get("slots")
  @RequirePermission("timetable.slot.read")
  @ApiOperation({ summary: "List timetable slots for the school" })
  @ApiResponse({ status: 200, type: [TimetableSlotResponseDto] })
  async listSlots(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListTimetableSlotsQuerySchema)) query: ListTimetableSlotsQueryDto,
  ): Promise<TimetableSlotResponseDto[]> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    return this.timetableService.listSlots(req.user.schoolId, req.user.userId, perms, query);
  }

  @Post("slots")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes slot creation to audit_logs")
  @ApiOperation({ summary: "Create a timetable slot" })
  @ApiResponse({ status: 201, type: TimetableSlotResponseDto })
  async createSlot(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateTimetableSlotSchema)) dto: CreateTimetableSlotDto,
  ): Promise<TimetableSlotResponseDto> {
    return this.timetableService.createSlot(req.user.schoolId, req.user.userId, dto);
  }

  @Put("slots/:id")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes slot update to audit_logs")
  @ApiOperation({ summary: "Update a timetable slot" })
  @ApiResponse({ status: 200, type: TimetableSlotResponseDto })
  async updateSlot(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateTimetableSlotSchema)) dto: UpdateTimetableSlotDto,
  ): Promise<TimetableSlotResponseDto> {
    return this.timetableService.updateSlot(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("slots/:id")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes slot deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a timetable slot" })
  @ApiResponse({ status: 200, type: TimetableDeleteResponseDto })
  async deleteSlot(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<TimetableDeleteResponseDto> {
    return this.timetableService.deleteSlot(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Teacher Leave Requests
  // =========================================================

  @Get("leaves")
  @RequireAnyPermission("timetable.leave.request", "timetable.leave.approve")
  @ApiOperation({ summary: "List teacher leave requests" })
  @ApiResponse({ status: 200, type: [TeacherLeaveResponseDto] })
  async listLeaves(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListLeavesQuerySchema)) query: ListLeavesQueryDto,
  ): Promise<TeacherLeaveResponseDto[]> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    const canApprove = perms.includes("timetable.leave.approve");
    return this.timetableService.listLeaves(req.user.schoolId, req.user.userId, canApprove, query);
  }

  @Post("leaves")
  @RequirePermission("timetable.leave.request")
  @AuditHandledInTransaction("TimetableService writes leave request creation to audit_logs")
  @ApiOperation({ summary: "Submit a teacher leave request" })
  @ApiResponse({ status: 201, type: TeacherLeaveResponseDto })
  async createLeaveRequest(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateLeaveRequestSchema)) dto: CreateLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    const canApprove = perms.includes("timetable.leave.approve");
    return this.timetableService.createLeaveRequest(
      req.user.schoolId,
      req.user.userId,
      canApprove,
      dto,
    );
  }

  @Post("leaves/:id/approve")
  @RequirePermission("timetable.leave.approve")
  @AuditHandledInTransaction("TimetableService writes leave approval to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Approve a pending teacher leave request" })
  @ApiResponse({ status: 200, type: TeacherLeaveResponseDto })
  async approveLeave(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ReviewLeaveRequestSchema)) dto: ReviewLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    return this.timetableService.approveLeave(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("leaves/:id/reject")
  @RequirePermission("timetable.leave.approve")
  @AuditHandledInTransaction("TimetableService writes leave rejection to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Reject a pending teacher leave request" })
  @ApiResponse({ status: 200, type: TeacherLeaveResponseDto })
  async rejectLeave(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ReviewLeaveRequestSchema)) dto: ReviewLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    return this.timetableService.rejectLeave(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("leaves/:id/cancel")
  @RequirePermission("timetable.leave.request")
  @AuditHandledInTransaction("TimetableService writes leave cancellation to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Cancel own pending or approved leave request" })
  @ApiResponse({ status: 200, type: TeacherLeaveResponseDto })
  async cancelLeave(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<TeacherLeaveResponseDto> {
    return this.timetableService.cancelLeave(req.user.schoolId, req.user.userId, id);
  }

  @Post("leaves/:id/revoke")
  @RequirePermission("timetable.leave.approve")
  @AuditHandledInTransaction("TimetableService writes leave revocation to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Revoke an approved leave request and cancel linked substitutions" })
  @ApiResponse({ status: 200, type: TeacherLeaveResponseDto })
  async revokeLeave(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ReviewLeaveRequestSchema)) dto: ReviewLeaveRequestDto,
  ): Promise<TeacherLeaveResponseDto> {
    return this.timetableService.revokeLeave(req.user.schoolId, req.user.userId, id, dto);
  }

  // =========================================================
  // Substitutions
  // =========================================================

  @Get("substitutions")
  @RequirePermission("timetable.slot.read")
  @ApiOperation({ summary: "List timetable substitutions" })
  @ApiResponse({ status: 200, type: [TimetableSubstitutionResponseDto] })
  async listSubstitutions(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListSubstitutionsQuerySchema)) query: ListSubstitutionsQueryDto,
  ): Promise<TimetableSubstitutionResponseDto[]> {
    const perms = await this.roleService.getEffectivePermissions(
      req.user.schoolId,
      req.user.userId,
    );
    return this.timetableService.listSubstitutions(
      req.user.schoolId,
      req.user.userId,
      perms,
      query,
    );
  }

  @Post("substitutions")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes substitution creation to audit_logs")
  @ApiOperation({ summary: "Assign a substitute teacher for a timetable slot and date" })
  @ApiResponse({ status: 201, type: TimetableSubstitutionResponseDto })
  async createSubstitution(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateSubstitutionSchema)) dto: CreateSubstitutionDto,
  ): Promise<TimetableSubstitutionResponseDto> {
    return this.timetableService.createSubstitution(req.user.schoolId, req.user.userId, dto);
  }

  @Post("substitutions/:id/cancel")
  @RequirePermission("timetable.slot.write")
  @AuditHandledInTransaction("TimetableService writes substitution cancellation to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Cancel an active timetable substitution" })
  @ApiResponse({ status: 200, type: TimetableSubstitutionResponseDto })
  async cancelSubstitution(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<TimetableSubstitutionResponseDto> {
    return this.timetableService.cancelSubstitution(req.user.schoolId, req.user.userId, id);
  }
}
