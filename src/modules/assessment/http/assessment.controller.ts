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
import { AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import { RequirePermission } from "../../../common/decorators/require-permission.decorator";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { RoleService } from "../../identity/application/role.service";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { AssessmentService } from "../application/assessment.service";
import {
  ConfirmLogoUploadDto,
  ConfirmLogoUploadSchema,
  CreateExamDto,
  CreateExamSchema,
  CreateGradingSchemeDto,
  CreateGradingSchemeSchema,
  CreateLogoUploadIntentDto,
  CreateLogoUploadIntentSchema,
  CreateModerationDto,
  CreateModerationSchema,
  ExamResultsQueryDto,
  ExamResultsQuerySchema,
  ExcludeExamSubjectDto,
  ExcludeExamSubjectSchema,
  HallTicketsQueryDto,
  HallTicketsQuerySchema,
  ListExamsQueryDto,
  ListExamsQuerySchema,
  LockSubjectMarksDto,
  LockSubjectMarksSchema,
  RaiseDisputeDto,
  RaiseDisputeSchema,
  ResolveDisputeDto,
  ResolveDisputeSchema,
  ReviewModerationDto,
  ReviewModerationSchema,
  SaveSubjectMarksDto,
  SaveSubjectMarksSchema,
  SetTermGradingSchemeDto,
  SetTermGradingSchemeSchema,
  TermWeightedResultsQueryDto,
  TermWeightedResultsQuerySchema,
  UnlockSubjectMarksDto,
  UnlockSubjectMarksSchema,
  UnpublishClassDto,
  UnpublishClassSchema,
  UpdateGradingSchemeDto,
  UpdateGradingSchemeSchema,
  UpsertExamSubjectDto,
  UpsertExamSubjectSchema,
} from "../dto/assessment.dto";

interface AuthenticatedRequest extends FastifyRequest {
  user: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@ApiTags("Assessment")
@ApiBearerAuth()
@Controller("assessment")
@UseGuards(JwtAuthGuard, PoliciesGuard)
export class AssessmentController {
  constructor(
    private readonly assessmentService: AssessmentService,
    private readonly roleService: RoleService,
  ) {}

  private async getPermissions(req: AuthenticatedRequest): Promise<string[]> {
    return this.roleService.getEffectivePermissions(req.user.schoolId, req.user.userId);
  }

  // ------------------------------------------------------------------
  // Grading Schemes
  // ------------------------------------------------------------------

  @Post("grading-schemes/seed-templates")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes grading template seeding to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Seed CBSE-style and ICSE-style starting grading templates" })
  @ApiResponse({ status: 200 })
  async seedTemplates(@Req() req: AuthenticatedRequest) {
    return this.assessmentService.seedStartingTemplates(req.user.schoolId, req.user.userId);
  }

  @Get("grading-schemes")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({ summary: "List school grading schemes and lower-bound bands" })
  @ApiResponse({ status: 200 })
  async listSchemes(@Req() req: AuthenticatedRequest) {
    return this.assessmentService.listGradingSchemes(req.user.schoolId);
  }

  @Post("grading-schemes")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes grading scheme creation to audit_logs")
  @ApiOperation({ summary: "Create a grading scheme with lower-bound bands" })
  @ApiResponse({ status: 201 })
  async createScheme(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateGradingSchemeSchema)) dto: CreateGradingSchemeDto,
  ) {
    return this.assessmentService.createGradingScheme(req.user.schoolId, req.user.userId, dto);
  }

  @Put("grading-schemes/:schemeId")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes grading scheme update to audit_logs")
  @ApiOperation({ summary: "Update a grading scheme (does not alter published snapshots)" })
  @ApiResponse({ status: 200 })
  async updateScheme(
    @Req() req: AuthenticatedRequest,
    @Param("schemeId") schemeId: string,
    @Body(new ZodValidationPipe(UpdateGradingSchemeSchema)) dto: UpdateGradingSchemeDto,
  ) {
    return this.assessmentService.updateGradingScheme(
      req.user.schoolId,
      schemeId,
      req.user.userId,
      dto,
    );
  }

  // ------------------------------------------------------------------
  // Exams & Schedules
  // ------------------------------------------------------------------

  @Get("exams")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({
    summary: "List exams (families see released schedules / published results only)",
  })
  @ApiResponse({ status: 200 })
  async listExams(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListExamsQuerySchema)) query: ListExamsQueryDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.listExams(req.user.schoolId, req.user.userId, perms, query);
  }

  @Post("exams")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes exam creation to audit_logs")
  @ApiOperation({ summary: "Create an exam linked to an academic year, term, and grading scheme" })
  @ApiResponse({ status: 201 })
  async createExam(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateExamSchema)) dto: CreateExamDto,
  ) {
    return this.assessmentService.createExam(req.user.schoolId, req.user.userId, dto);
  }

  @Get("exams/:examId")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({ summary: "Get exam details and subject schedule" })
  @ApiResponse({ status: 200 })
  async getExam(@Req() req: AuthenticatedRequest, @Param("examId") examId: string) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.getExamDetail(req.user.schoolId, examId, req.user.userId, perms);
  }

  @Post("exams/:examId/subjects")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes exam subject schedule to audit_logs")
  @ApiOperation({ summary: "Create or update an exam subject schedule for a section" })
  @ApiResponse({ status: 201 })
  async upsertExamSubject(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Body(new ZodValidationPipe(UpsertExamSubjectSchema)) dto: UpsertExamSubjectDto,
  ) {
    return this.assessmentService.upsertExamSubject(
      req.user.schoolId,
      examId,
      req.user.userId,
      dto,
    );
  }

  @Delete("exams/:examId/subjects/:examSubjectId")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes exam subject deletion to audit_logs")
  @ApiOperation({ summary: "Delete an exam subject schedule if no marks exist" })
  @ApiResponse({ status: 200 })
  async deleteExamSubject(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("examSubjectId") examSubjectId: string,
  ) {
    return this.assessmentService.deleteExamSubject(
      req.user.schoolId,
      examId,
      examSubjectId,
      req.user.userId,
    );
  }

  @Post("exams/:examId/excluded-subjects")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes exam subject exclusion to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Record explicit exclusion of a curriculum subject from an exam section",
  })
  @ApiResponse({ status: 200 })
  async excludeExamSubject(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Body(new ZodValidationPipe(ExcludeExamSubjectSchema)) dto: ExcludeExamSubjectDto,
  ) {
    return this.assessmentService.excludeExamSubject(
      req.user.schoolId,
      examId,
      req.user.userId,
      dto,
    );
  }

  @Post("exams/:examId/release-schedule")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes exam schedule release to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Release exam schedule so timetable and hall tickets become visible" })
  @ApiResponse({ status: 200 })
  async releaseSchedule(@Req() req: AuthenticatedRequest, @Param("examId") examId: string) {
    return this.assessmentService.releaseExamSchedule(req.user.schoolId, examId, req.user.userId);
  }

  // ------------------------------------------------------------------
  // Marks Entry, Lock & Principal-Only 2FA Unlock
  // ------------------------------------------------------------------

  @Get("exams/:examId/subjects/:examSubjectId/marks")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({
    summary: "List marks for an exam subject (teachers scoped to assigned subjects)",
  })
  @ApiResponse({ status: 200 })
  async listMarks(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("examSubjectId") examSubjectId: string,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.listSubjectMarks(
      req.user.schoolId,
      examId,
      examSubjectId,
      req.user.userId,
      perms,
    );
  }

  @Put("exams/:examId/subjects/:examSubjectId/marks")
  @RequirePermission("assessment.grade.manage")
  @AuditHandledInTransaction("AssessmentService writes marks save and old/new audit to audit_logs")
  @ApiOperation({ summary: "Save marks with optimistic version check (409 on stale or locked)" })
  @ApiResponse({ status: 200 })
  async saveMarks(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("examSubjectId") examSubjectId: string,
    @Body(new ZodValidationPipe(SaveSubjectMarksSchema)) dto: SaveSubjectMarksDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.saveSubjectMarks(
      req.user.schoolId,
      examId,
      examSubjectId,
      req.user.userId,
      perms,
      dto,
    );
  }

  @Post("exams/:examId/subjects/:examSubjectId/lock")
  @RequirePermission("assessment.grade.manage")
  @AuditHandledInTransaction("AssessmentService writes marks lock to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Lock marks for an exam subject" })
  @ApiResponse({ status: 200 })
  async lockMarks(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("examSubjectId") examSubjectId: string,
    @Body(new ZodValidationPipe(LockSubjectMarksSchema)) dto: LockSubjectMarksDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.lockSubjectMarks(
      req.user.schoolId,
      examId,
      examSubjectId,
      req.user.userId,
      perms,
      dto,
    );
  }

  @Post("exams/:examId/subjects/:examSubjectId/unlock")
  @RequirePermission("assessment.grade.unlock")
  @AuditHandledInTransaction("AssessmentService writes principal marks unlock to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Principal-only audited unlock of locked marks (requires 2FA + reason)",
  })
  @ApiResponse({ status: 200 })
  async unlockMarks(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("examSubjectId") examSubjectId: string,
    @Body(new ZodValidationPipe(UnlockSubjectMarksSchema)) dto: UnlockSubjectMarksDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.unlockSubjectMarks(
      req.user.schoolId,
      examId,
      examSubjectId,
      req.user.userId,
      perms,
      dto,
    );
  }

  // ------------------------------------------------------------------
  // Moderations & Disputes
  // ------------------------------------------------------------------

  @Get("moderations")
  @RequirePermission("assessment.grade.manage")
  @ApiOperation({ summary: "List mark moderation requests" })
  @ApiResponse({ status: 200 })
  async listModerations(@Req() req: AuthenticatedRequest) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.listModerations(req.user.schoolId, req.user.userId, perms);
  }

  @Post("moderations")
  @RequirePermission("assessment.grade.manage")
  @AuditHandledInTransaction("AssessmentService writes mark moderation request to audit_logs")
  @ApiOperation({ summary: "Request a mark moderation" })
  @ApiResponse({ status: 201 })
  async createModeration(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateModerationSchema)) dto: CreateModerationDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.createModeration(req.user.schoolId, req.user.userId, perms, dto);
  }

  @Post("moderations/:moderationId/review")
  @RequirePermission("assessment.grade.unlock")
  @AuditHandledInTransaction("AssessmentService writes moderation review to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Principal-only 2FA review of mark moderation (cannot self-approve)" })
  @ApiResponse({ status: 200 })
  async reviewModeration(
    @Req() req: AuthenticatedRequest,
    @Param("moderationId") moderationId: string,
    @Body(new ZodValidationPipe(ReviewModerationSchema)) dto: ReviewModerationDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.reviewModeration(
      req.user.schoolId,
      moderationId,
      req.user.userId,
      perms,
      dto,
    );
  }

  @Get("disputes")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({ summary: "List mark disputes" })
  @ApiResponse({ status: 200 })
  async listDisputes(@Req() req: AuthenticatedRequest) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.listDisputes(req.user.schoolId, req.user.userId, perms);
  }

  @Post("disputes")
  @RequirePermission("assessment.exam.read")
  @AuditHandledInTransaction("AssessmentService writes mark dispute creation to audit_logs")
  @ApiOperation({ summary: "Raise a dispute on published marks (parent or student)" })
  @ApiResponse({ status: 201 })
  async raiseDispute(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(RaiseDisputeSchema)) dto: RaiseDisputeDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.raiseDispute(req.user.schoolId, req.user.userId, perms, dto);
  }

  @Post("disputes/:disputeId/resolve")
  @RequirePermission("assessment.grade.manage")
  @AuditHandledInTransaction("AssessmentService writes dispute resolution to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Resolve a dispute (creates moderation request; never edits marks directly)",
  })
  @ApiResponse({ status: 200 })
  async resolveDispute(
    @Req() req: AuthenticatedRequest,
    @Param("disputeId") disputeId: string,
    @Body(new ZodValidationPipe(ResolveDisputeSchema)) dto: ResolveDisputeDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.resolveDispute(
      req.user.schoolId,
      disputeId,
      req.user.userId,
      perms,
      dto,
    );
  }

  // ------------------------------------------------------------------
  // Per-Class Publish & Results
  // ------------------------------------------------------------------

  @Post("exams/:examId/classes/:classId/publish")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes per-class publish & ranks to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Publish exam results for a class (requires all marks locked, no pending moderations)",
  })
  @ApiResponse({ status: 200 })
  async publishClass(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("classId") classId: string,
  ) {
    return this.assessmentService.publishExamClass(
      req.user.schoolId,
      examId,
      classId,
      req.user.userId,
    );
  }

  @Post("exams/:examId/classes/:classId/unpublish")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes per-class unpublish to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Unpublish exam results for a class" })
  @ApiResponse({ status: 200 })
  async unpublishClass(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("classId") classId: string,
    @Body(new ZodValidationPipe(UnpublishClassSchema)) dto: UnpublishClassDto,
  ) {
    return this.assessmentService.unpublishExamClass(
      req.user.schoolId,
      examId,
      classId,
      req.user.userId,
      dto,
    );
  }

  @Get("exams/:examId/results")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({ summary: "Get computed/snapshotted exam results for a class" })
  @ApiResponse({ status: 200 })
  async getResults(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Query(new ZodValidationPipe(ExamResultsQuerySchema)) query: ExamResultsQueryDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.getExamClassResults(
      req.user.schoolId,
      examId,
      query.classId,
      req.user.userId,
      perms,
    );
  }

  @Put("terms/:termId/grading-scheme")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction(
    "AssessmentService writes term grading scheme config & snapshot to audit_logs",
  )
  @ApiOperation({ summary: "Set and snapshot the fixed grading scheme for term weighted results" })
  @ApiResponse({ status: 200 })
  async setTermGradingScheme(
    @Req() req: AuthenticatedRequest,
    @Param("termId") termId: string,
    @Body(new ZodValidationPipe(SetTermGradingSchemeSchema)) dto: SetTermGradingSchemeDto,
  ) {
    return this.assessmentService.setTermGradingScheme(
      req.user.schoolId,
      termId,
      req.user.userId,
      dto,
    );
  }

  @Get("terms/:termId/results")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({ summary: "Get term weighted results combining published class exams" })
  @ApiResponse({ status: 200 })
  async getTermResults(
    @Req() req: AuthenticatedRequest,
    @Param("termId") termId: string,
    @Query(new ZodValidationPipe(TermWeightedResultsQuerySchema))
    query: TermWeightedResultsQueryDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.getTermWeightedResults(
      req.user.schoolId,
      termId,
      query.classId,
      req.user.userId,
      perms,
    );
  }

  // ------------------------------------------------------------------
  // School Logo, Hall Tickets & Report Card PDFs (Phase 17b)
  // ------------------------------------------------------------------

  @Post("school-logo/upload-intent")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("Presigned logo upload intent; confirmation audited on commit")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Create presigned S3 upload intent for PNG/JPEG school logo (no SVG)" })
  @ApiResponse({ status: 200 })
  async createLogoIntent(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateLogoUploadIntentSchema)) dto: CreateLogoUploadIntentDto,
  ) {
    return this.assessmentService.createSchoolLogoUploadIntent(req.user.schoolId, dto);
  }

  @Post("school-logo/confirm")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes school logo update to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Confirm school logo upload after verifying PNG/JPEG magic bytes" })
  @ApiResponse({ status: 200 })
  async confirmLogoUpload(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(ConfirmLogoUploadSchema)) dto: ConfirmLogoUploadDto,
  ) {
    return this.assessmentService.confirmSchoolLogoUpload(req.user.schoolId, req.user.userId, dto);
  }

  @Delete("school-logo")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes school logo deletion to audit_logs")
  @ApiOperation({ summary: "Remove school logo" })
  @ApiResponse({ status: 200 })
  async deleteLogo(@Req() req: AuthenticatedRequest) {
    return this.assessmentService.deleteSchoolLogo(req.user.schoolId, req.user.userId);
  }

  @Get("exams/:examId/hall-tickets")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({
    summary: "Get hall tickets (requires released schedule; scoped to student section)",
  })
  @ApiResponse({ status: 200 })
  async getHallTickets(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Query(new ZodValidationPipe(HallTicketsQuerySchema)) query: HallTicketsQueryDto,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.getHallTickets(
      req.user.schoolId,
      examId,
      req.user.userId,
      perms,
      query,
    );
  }

  @Get("exams/:examId/hall-tickets/pdf")
  @RequirePermission("assessment.exam.read")
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      "Render A4 hall tickets PDF via Gotenberg (rate-limited; 1 student for family, section required for staff)",
  })
  @ApiResponse({ status: 200 })
  async getHallTicketsPdf(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Query(new ZodValidationPipe(HallTicketsQuerySchema)) query: HallTicketsQueryDto,
    @Res() reply: FastifyReply,
  ) {
    const perms = await this.getPermissions(req);
    const pdf = await this.assessmentService.getHallTicketsPdf(
      req.user.schoolId,
      examId,
      req.user.userId,
      perms,
      query,
    );
    return reply
      .header("Content-Type", "application/pdf")
      .header("Content-Disposition", `inline; filename="hall-tickets-${examId}.pdf"`)
      .send(pdf);
  }

  @Post("exams/:examId/classes/:classId/report-cards/generate")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes report card job creation to audit_logs")
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: "Queue bulk A4 report card PDF generation for a published class" })
  @ApiResponse({ status: 202 })
  async generateReportCards(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("classId") classId: string,
  ) {
    return this.assessmentService.enqueueClassReportCards(
      req.user.schoolId,
      examId,
      classId,
      req.user.userId,
    );
  }

  @Get("report-card-jobs/:jobId")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({ summary: "Get status of a bulk report card PDF generation job" })
  @ApiResponse({ status: 200 })
  async getReportCardJob(@Req() req: AuthenticatedRequest, @Param("jobId") jobId: string) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.getReportCardJob(
      req.user.schoolId,
      jobId,
      req.user.userId,
      perms,
    );
  }

  @Post("report-card-jobs/:jobId/retry")
  @RequirePermission("assessment.exam.write")
  @AuditHandledInTransaction("AssessmentService writes report card job retry to audit_logs")
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: "Retry a failed bulk report card PDF generation job" })
  @ApiResponse({ status: 202 })
  async retryReportCardJob(@Req() req: AuthenticatedRequest, @Param("jobId") jobId: string) {
    return this.assessmentService.retryReportCardJob(req.user.schoolId, jobId, req.user.userId);
  }

  @Get("exams/:examId/report-cards/:studentId/pdf")
  @RequirePermission("assessment.exam.read")
  @ApiOperation({
    summary: "Get short-lived signed download URL for an active published report card PDF",
  })
  @ApiResponse({ status: 200 })
  async getReportCardPdf(
    @Req() req: AuthenticatedRequest,
    @Param("examId") examId: string,
    @Param("studentId") studentId: string,
  ) {
    const perms = await this.getPermissions(req);
    return this.assessmentService.getReportCardPdfDownloadUrl(
      req.user.schoolId,
      examId,
      studentId,
      req.user.userId,
      perms,
    );
  }
}
