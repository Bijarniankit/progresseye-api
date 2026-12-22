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
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import type { FastifyRequest } from "fastify";
import { AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import { RequirePermission } from "../../../common/decorators/require-permission.decorator";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { PeopleService } from "../application/people.service";
import {
  ConfirmPhotoUploadDto,
  ConfirmPhotoUploadSchema,
  CreateEnrollmentDto,
  CreateEnrollmentSchema,
  CreateGuardianDto,
  CreateGuardianSchema,
  CreatePhotoUploadUrlDto,
  CreatePhotoUploadUrlSchema,
  CreateStaffDto,
  CreateStaffSchema,
  CreateStudentDto,
  CreateStudentSchema,
  EnrollmentResponseDto,
  GuardianListResponseDto,
  GuardianResponseDto,
  LinkGuardianDto,
  LinkGuardianSchema,
  ListGuardiansQueryDto,
  ListGuardiansQuerySchema,
  ListStaffQueryDto,
  ListStaffQuerySchema,
  ListStudentsQueryDto,
  ListStudentsQuerySchema,
  ParentConnectionRequestItemDto,
  ParentConnectionSubmitResponseDto,
  PeopleDeleteResponseDto,
  PhotoConfirmResponseDto,
  PhotoReadUrlResponseDto,
  PhotoUploadPostResponseDto,
  ReviewParentConnectionRequestDto,
  ReviewParentConnectionRequestSchema,
  StaffListResponseDto,
  StaffResponseDto,
  StudentDetailResponseDto,
  StudentGuardianLinkResponseDto,
  StudentListResponseDto,
  StudentResponseDto,
  StudentStatusTransitionDto,
  StudentStatusTransitionSchema,
  SubmitParentConnectionRequestDto,
  SubmitParentConnectionRequestSchema,
  TransferSectionDto,
  TransferSectionSchema,
  UpdateGuardianDto,
  UpdateGuardianSchema,
  UpdateStaffDto,
  UpdateStaffSchema,
  UpdateStudentDto,
  UpdateStudentSchema,
} from "../dto/people.dto";

interface AuthenticatedRequest extends FastifyRequest {
  user: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@ApiTags("People & Directory")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PoliciesGuard)
@AuditHandledInTransaction(
  "All people mutations write PII-safe audit logs inside Prisma withTenant transactions.",
)
@Controller("people")
export class PeopleController {
  constructor(private readonly peopleService: PeopleService) {}

  // ─── Staff ────────────────────────────────────────────────────────────────

  @Get("staff")
  @RequirePermission("people.staff.read")
  @ApiOperation({ summary: "List school staff profiles" })
  @ApiResponse({ status: 200, type: StaffListResponseDto })
  async listStaff(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListStaffQuerySchema)) query: ListStaffQueryDto,
  ): Promise<StaffListResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.peopleService.listStaff(req.user.schoolId, actor, query);
  }

  @Get("staff/:id")
  @RequirePermission("people.staff.read")
  @ApiOperation({ summary: "Get a staff profile by ID" })
  @ApiResponse({ status: 200, type: StaffResponseDto })
  async getStaff(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<StaffResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.peopleService.getStaff(req.user.schoolId, actor, id);
  }

  @Post("staff")
  @RequirePermission("people.staff.write")
  @ApiOperation({ summary: "Create a staff profile" })
  @ApiResponse({ status: 201, type: StaffResponseDto })
  createStaff(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateStaffSchema)) dto: CreateStaffDto,
  ): Promise<StaffResponseDto> {
    return this.peopleService.createStaff(req.user.schoolId, req.user.userId, dto);
  }

  @Put("staff/:id")
  @RequirePermission("people.staff.write")
  @ApiOperation({ summary: "Update a staff profile" })
  @ApiResponse({ status: 200, type: StaffResponseDto })
  updateStaff(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateStaffSchema)) dto: UpdateStaffDto,
  ): Promise<StaffResponseDto> {
    return this.peopleService.updateStaff(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("staff/:id")
  @RequirePermission("people.staff.write")
  @ApiOperation({ summary: "Soft-delete a staff profile" })
  @ApiResponse({ status: 200, type: PeopleDeleteResponseDto })
  deleteStaff(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<PeopleDeleteResponseDto> {
    return this.peopleService.deleteStaff(req.user.schoolId, req.user.userId, id);
  }

  // ─── Students & Enrollments ───────────────────────────────────────────────

  @Get("students")
  @RequirePermission("people.student.read")
  @ApiOperation({ summary: "List students (scoped by role)" })
  @ApiResponse({ status: 200, type: StudentListResponseDto })
  async listStudents(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListStudentsQuerySchema)) query: ListStudentsQueryDto,
  ): Promise<StudentListResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.peopleService.listStudents(req.user.schoolId, actor, query);
  }

  @Get("students/:id")
  @RequirePermission("people.student.read")
  @ApiOperation({ summary: "Get student profile with guardians and enrollment history" })
  @ApiResponse({ status: 200, type: StudentDetailResponseDto })
  async getStudent(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<StudentDetailResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.peopleService.getStudent(req.user.schoolId, actor, id);
  }

  @Post("students")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Create student with initial guardian and academic enrollment" })
  @ApiResponse({ status: 201, type: StudentDetailResponseDto })
  createStudent(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateStudentSchema)) dto: CreateStudentDto,
  ): Promise<StudentDetailResponseDto> {
    return this.peopleService.createStudent(req.user.schoolId, req.user.userId, dto);
  }

  @Put("students/:id")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Update student profile" })
  @ApiResponse({ status: 200, type: StudentResponseDto })
  updateStudent(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateStudentSchema)) dto: UpdateStudentDto,
  ): Promise<StudentResponseDto> {
    return this.peopleService.updateStudent(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("students/:id/status")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Transition student lifecycle status" })
  @ApiResponse({ status: 200, type: StudentResponseDto })
  transitionStudentStatus(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(StudentStatusTransitionSchema)) dto: StudentStatusTransitionDto,
  ): Promise<StudentResponseDto> {
    return this.peopleService.transitionStudentStatus(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("students/:id/enrollments")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Enroll student in an academic year and section" })
  @ApiResponse({ status: 201, type: EnrollmentResponseDto })
  createEnrollment(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CreateEnrollmentSchema)) dto: CreateEnrollmentDto,
  ): Promise<EnrollmentResponseDto> {
    return this.peopleService.createEnrollment(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("students/:id/enrollments/transfer")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Transfer student to another section within the same academic year" })
  @ApiResponse({ status: 200, type: EnrollmentResponseDto })
  transferEnrollmentSection(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(TransferSectionSchema)) dto: TransferSectionDto,
  ): Promise<EnrollmentResponseDto> {
    return this.peopleService.transferEnrollmentSection(
      req.user.schoolId,
      req.user.userId,
      id,
      dto,
    );
  }

  // ─── Guardians ────────────────────────────────────────────────────────────

  @Get("guardians")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "List guardians in school" })
  @ApiResponse({ status: 200, type: GuardianListResponseDto })
  listGuardians(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListGuardiansQuerySchema)) query: ListGuardiansQueryDto,
  ): Promise<GuardianListResponseDto> {
    return this.peopleService.listGuardians(req.user.schoolId, query);
  }

  @Post("guardians")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Create a guardian profile" })
  @ApiResponse({ status: 201, type: GuardianResponseDto })
  createGuardian(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateGuardianSchema)) dto: CreateGuardianDto,
  ): Promise<GuardianResponseDto> {
    return this.peopleService.createGuardian(req.user.schoolId, req.user.userId, dto);
  }

  @Put("guardians/:id")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Update a guardian profile" })
  @ApiResponse({ status: 200, type: GuardianResponseDto })
  updateGuardian(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateGuardianSchema)) dto: UpdateGuardianDto,
  ): Promise<GuardianResponseDto> {
    return this.peopleService.updateGuardian(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("students/:id/guardians")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Link an existing guardian to a student" })
  @ApiResponse({ status: 201, type: StudentGuardianLinkResponseDto })
  linkGuardian(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(LinkGuardianSchema)) dto: LinkGuardianDto,
  ): Promise<StudentGuardianLinkResponseDto> {
    return this.peopleService.linkGuardianToStudent(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("students/:id/guardians/:guardianId")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Unlink a guardian from a student (must keep at least one)" })
  @ApiResponse({ status: 200, type: PeopleDeleteResponseDto })
  unlinkGuardian(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Param("guardianId") guardianId: string,
  ): Promise<PeopleDeleteResponseDto> {
    return this.peopleService.unlinkGuardianFromStudent(
      req.user.schoolId,
      req.user.userId,
      id,
      guardianId,
    );
  }

  // ─── Parent Connection Requests ───────────────────────────────────────────

  @Post("parent-requests")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 900_000 } })
  @RequirePermission("people.student.read")
  @ApiOperation({ summary: "Submit non-enumerating parent-student connection request" })
  @ApiResponse({ status: 200, type: ParentConnectionSubmitResponseDto })
  async submitParentConnectionRequest(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(SubmitParentConnectionRequestSchema))
    dto: SubmitParentConnectionRequestDto,
  ): Promise<ParentConnectionSubmitResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.peopleService.submitParentConnectionRequest(req.user.schoolId, actor, dto);
  }

  @Get("parent-requests")
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "List parent-student connection requests for staff review" })
  @ApiResponse({ status: 200, type: [ParentConnectionRequestItemDto] })
  listParentConnectionRequests(
    @Req() req: AuthenticatedRequest,
  ): Promise<ParentConnectionRequestItemDto[]> {
    return this.peopleService.listParentConnectionRequests(req.user.schoolId);
  }

  @Post("parent-requests/:id/review")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Approve or reject a parent connection request" })
  @ApiResponse({ status: 200, type: ParentConnectionRequestItemDto })
  reviewParentConnectionRequest(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ReviewParentConnectionRequestSchema))
    dto: ReviewParentConnectionRequestDto,
  ): Promise<ParentConnectionRequestItemDto> {
    return this.peopleService.reviewParentConnectionRequest(
      req.user.schoolId,
      req.user.userId,
      id,
      dto,
    );
  }

  // ─── Student Photos ───────────────────────────────────────────────────────

  @Post("students/:id/photo/upload-url")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Create presigned POST policy for student photo upload" })
  @ApiResponse({ status: 200, type: PhotoUploadPostResponseDto })
  createPhotoUploadUrl(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CreatePhotoUploadUrlSchema)) dto: CreatePhotoUploadUrlDto,
  ): Promise<PhotoUploadPostResponseDto> {
    return this.peopleService.createPhotoUploadPost(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("students/:id/photo/confirm")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("people.student.write")
  @ApiOperation({ summary: "Confirm student photo upload and enqueue worker resize" })
  @ApiResponse({ status: 200, type: PhotoConfirmResponseDto })
  confirmPhotoUpload(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(ConfirmPhotoUploadSchema)) dto: ConfirmPhotoUploadDto,
  ): Promise<PhotoConfirmResponseDto> {
    return this.peopleService.confirmPhotoUpload(req.user.schoolId, req.user.userId, id, dto);
  }

  @Get("students/:id/photo-url")
  @RequirePermission("people.student.read")
  @ApiOperation({ summary: "Get short-lived signed read URL for a student photo" })
  @ApiQuery({ name: "variant", required: false, enum: ["profile", "thumb"] })
  @ApiResponse({ status: 200, type: PhotoReadUrlResponseDto })
  async getPhotoReadUrl(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Query("variant") variant?: "profile" | "thumb",
  ): Promise<PhotoReadUrlResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.peopleService.getPhotoReadUrl(
      req.user.schoolId,
      actor,
      id,
      variant === "thumb" ? "thumb" : "profile",
    );
  }
}
