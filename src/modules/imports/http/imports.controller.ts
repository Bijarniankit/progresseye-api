import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from "@nestjs/swagger";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AuditExempt, AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import { RequireAnyPermission } from "../../../common/decorators/require-permission.decorator";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { PeopleService } from "../../people/application/people.service";
import { ImportsService } from "../application/imports.service";
import type { ImportEntityType, ImportFormat } from "../domain/import-parser";
import {
  CommitImportJobDto,
  CreateImportJobDto,
  CreateImportUploadUrlDto,
  ImportErrorReportUrlResponseDto,
  ImportJobListResponseDto,
  ImportJobResponseDto,
  ImportUploadPostResponseDto,
} from "./dto/imports.dto";

type AuthedRequest = FastifyRequest & {
  user: { schoolId: string; userId: string };
};

@ApiTags("Bulk Import")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PoliciesGuard)
@Controller("imports")
export class ImportsController {
  constructor(
    private readonly importsService: ImportsService,
    private readonly peopleService: PeopleService,
  ) {}

  @Get("templates/:entity")
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "Download CSV or XLSX import template for an entity" })
  @ApiParam({ name: "entity", enum: ["students", "staff", "subjects"] })
  @ApiQuery({ name: "format", required: false, enum: ["csv", "xlsx"] })
  @ApiResponse({ status: 200, description: "Template file binary" })
  async getTemplate(
    @Req() req: AuthedRequest,
    @Param("entity") entity: string,
    @Query("format") format = "csv",
    @Res() reply: FastifyReply,
  ): Promise<void> {
    if (!["students", "staff", "subjects"].includes(entity)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "entity must be students, staff, or subjects.",
      });
    }
    if (!["csv", "xlsx"].includes(format)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "format must be csv or xlsx.",
      });
    }

    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    const tpl = await this.importsService.getTemplate(
      actor.permissions,
      entity as ImportEntityType,
      format as ImportFormat,
    );

    reply
      .header("Content-Type", tpl.contentType)
      .header("Content-Disposition", `attachment; filename="${tpl.filename}"`)
      .header("Cache-Control", "no-store")
      .send(tpl.buffer);
  }

  @Post("upload-url")
  @HttpCode(HttpStatus.OK)
  @AuditExempt(
    "Presigned S3 upload URL issuance only; job creation is atomically audited in createJob.",
  )
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "Create presigned S3 upload POST for an import file" })
  @ApiResponse({ status: 200, type: ImportUploadPostResponseDto })
  async createUploadUrl(
    @Req() req: AuthedRequest,
    @Body() dto: CreateImportUploadUrlDto,
  ): Promise<ImportUploadPostResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.importsService.createUploadUrl(req.user.schoolId, actor.permissions, dto);
  }

  @Post("jobs")
  @AuditHandledInTransaction(
    "ImportsService atomically writes IMPORT_JOB_CREATED audit logs inside withTenant.",
  )
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "Register uploaded file and enqueue dry-run validation job" })
  @ApiResponse({ status: 201, type: ImportJobResponseDto })
  async createJob(
    @Req() req: AuthedRequest,
    @Body() dto: CreateImportJobDto,
  ): Promise<ImportJobResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.importsService.createJob(
      req.user.schoolId,
      req.user.userId,
      actor.permissions,
      dto,
    );
  }

  @Get("jobs")
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "List recent bulk import jobs for permitted entities" })
  @ApiResponse({ status: 200, type: ImportJobListResponseDto })
  async listJobs(@Req() req: AuthedRequest): Promise<ImportJobListResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.importsService.listJobs(req.user.schoolId, actor.permissions);
  }

  @Get("jobs/:id")
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "Get bulk import job status, dry-run preview, and counts" })
  @ApiResponse({ status: 200, type: ImportJobResponseDto })
  async getJob(
    @Req() req: AuthedRequest,
    @Param("id", ParseUUIDPipe) id: string,
  ): Promise<ImportJobResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.importsService.getJob(req.user.schoolId, actor.permissions, id);
  }

  @Post("jobs/:id/commit")
  @HttpCode(HttpStatus.ACCEPTED)
  @AuditHandledInTransaction(
    "ImportsService atomically writes IMPORT_COMMIT_STARTED audit logs inside withTenant.",
  )
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "Confirm and enqueue worker commit for a dry-run-ready import job" })
  @ApiResponse({ status: 202, type: ImportJobResponseDto })
  async commitJob(
    @Req() req: AuthedRequest,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: CommitImportJobDto,
  ): Promise<ImportJobResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.importsService.commitJob(
      req.user.schoolId,
      req.user.userId,
      actor.permissions,
      id,
      dto,
    );
  }

  @Get("jobs/:id/error-report")
  @RequireAnyPermission("people.student.write", "people.staff.write", "academic.class.write")
  @ApiOperation({ summary: "Get short-lived signed download URL for row-level error CSV" })
  @ApiResponse({ status: 200, type: ImportErrorReportUrlResponseDto })
  async getErrorReportUrl(
    @Req() req: AuthedRequest,
    @Param("id", ParseUUIDPipe) id: string,
  ): Promise<ImportErrorReportUrlResponseDto> {
    const actor = await this.peopleService.resolveActorContext(req.user.schoolId, req.user.userId);
    return this.importsService.getErrorReportUrl(req.user.schoolId, actor.permissions, id);
  }
}
