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
import { FeatureFlagsGuard } from "../../../common/guards/feature-flags.guard";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { AcademicService } from "../application/academic.service";
import {
  AcademicDeleteResponseDto,
  AcademicYearResponseDto,
  AssignTeacherDto,
  AssignTeacherSchema,
  CreateAcademicYearDto,
  CreateAcademicYearSchema,
  CreateSchoolClassDto,
  CreateSchoolClassSchema,
  CreateSectionDto,
  CreateSectionSchema,
  CreateSectionSubjectDto,
  CreateSectionSubjectSchema,
  CreateSubjectDto,
  CreateSubjectSchema,
  CreateTermDto,
  CreateTermSchema,
  ListAcademicQueryDto,
  ListAcademicQuerySchema,
  ListSectionsQueryDto,
  ListSectionsQuerySchema,
  SchoolClassResponseDto,
  SectionResponseDto,
  SectionSubjectResponseDto,
  SubjectResponseDto,
  TeacherOptionDto,
  TermResponseDto,
  UpdateAcademicYearDto,
  UpdateAcademicYearSchema,
  UpdateSchoolClassDto,
  UpdateSchoolClassSchema,
  UpdateSectionDto,
  UpdateSectionSchema,
  UpdateSubjectDto,
  UpdateSubjectSchema,
  UpdateTermDto,
  UpdateTermSchema,
} from "../dto/academic.dto";

interface AuthenticatedRequest extends FastifyRequest {
  user: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@ApiTags("Academic Structure")
@ApiBearerAuth()
@Controller("academic")
@UseGuards(JwtAuthGuard, PoliciesGuard, FeatureFlagsGuard)
export class AcademicController {
  constructor(private readonly academicService: AcademicService) {}

  // =========================================================
  // Academic Years
  // =========================================================

  @Get("years")
  @RequireAnyPermission("academic.class.read", "academic.year.manage")
  @ApiOperation({ summary: "List academic years for the current school" })
  @ApiResponse({ status: 200, type: [AcademicYearResponseDto] })
  async listYears(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListAcademicQuerySchema)) query: ListAcademicQueryDto,
  ): Promise<AcademicYearResponseDto[]> {
    return this.academicService.listAcademicYears(req.user.schoolId, query);
  }

  @Post("years")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes academic year creation to audit_logs")
  @ApiOperation({ summary: "Create a new academic year" })
  @ApiResponse({ status: 201, type: AcademicYearResponseDto })
  async createYear(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateAcademicYearSchema)) dto: CreateAcademicYearDto,
  ): Promise<AcademicYearResponseDto> {
    return this.academicService.createAcademicYear(req.user.schoolId, req.user.userId, dto);
  }

  @Put("years/:id")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes academic year update to audit_logs")
  @ApiOperation({ summary: "Update an academic year" })
  @ApiResponse({ status: 200, type: AcademicYearResponseDto })
  async updateYear(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateAcademicYearSchema)) dto: UpdateAcademicYearDto,
  ): Promise<AcademicYearResponseDto> {
    return this.academicService.updateAcademicYear(req.user.schoolId, req.user.userId, id, dto);
  }

  @Post("years/:id/activate")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes academic year activation to audit_logs")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Set an academic year as the active year for the school" })
  @ApiResponse({ status: 200, type: AcademicYearResponseDto })
  async activateYear(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicYearResponseDto> {
    return this.academicService.activateAcademicYear(req.user.schoolId, req.user.userId, id);
  }

  @Delete("years/:id")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes academic year deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete an inactive academic year without children" })
  @ApiResponse({ status: 200, type: AcademicDeleteResponseDto })
  async deleteYear(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicDeleteResponseDto> {
    return this.academicService.deleteAcademicYear(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Terms
  // =========================================================

  @Get("years/:yearId/terms")
  @RequireAnyPermission("academic.class.read", "academic.year.manage")
  @ApiOperation({ summary: "List terms for an academic year" })
  @ApiResponse({ status: 200, type: [TermResponseDto] })
  async listTerms(
    @Req() req: AuthenticatedRequest,
    @Param("yearId") yearId: string,
  ): Promise<TermResponseDto[]> {
    return this.academicService.listTerms(req.user.schoolId, yearId);
  }

  @Post("years/:yearId/terms")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes term creation to audit_logs")
  @ApiOperation({ summary: "Create a term inside an academic year" })
  @ApiResponse({ status: 201, type: TermResponseDto })
  async createTerm(
    @Req() req: AuthenticatedRequest,
    @Param("yearId") yearId: string,
    @Body(new ZodValidationPipe(CreateTermSchema)) dto: CreateTermDto,
  ): Promise<TermResponseDto> {
    return this.academicService.createTerm(req.user.schoolId, req.user.userId, yearId, dto);
  }

  @Put("terms/:id")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes term update to audit_logs")
  @ApiOperation({ summary: "Update a term" })
  @ApiResponse({ status: 200, type: TermResponseDto })
  async updateTerm(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateTermSchema)) dto: UpdateTermDto,
  ): Promise<TermResponseDto> {
    return this.academicService.updateTerm(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("terms/:id")
  @RequirePermission("academic.year.manage")
  @AuditHandledInTransaction("AcademicService writes term deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a term" })
  @ApiResponse({ status: 200, type: AcademicDeleteResponseDto })
  async deleteTerm(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicDeleteResponseDto> {
    return this.academicService.deleteTerm(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Classes
  // =========================================================

  @Get("classes")
  @RequirePermission("academic.class.read")
  @ApiOperation({ summary: "List grade-level classes" })
  @ApiResponse({ status: 200, type: [SchoolClassResponseDto] })
  async listClasses(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListAcademicQuerySchema)) query: ListAcademicQueryDto,
  ): Promise<SchoolClassResponseDto[]> {
    return this.academicService.listClasses(req.user.schoolId, query);
  }

  @Post("classes")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes class creation to audit_logs")
  @ApiOperation({ summary: "Create a class" })
  @ApiResponse({ status: 201, type: SchoolClassResponseDto })
  async createClass(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateSchoolClassSchema)) dto: CreateSchoolClassDto,
  ): Promise<SchoolClassResponseDto> {
    return this.academicService.createClass(req.user.schoolId, req.user.userId, dto);
  }

  @Put("classes/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes class update to audit_logs")
  @ApiOperation({ summary: "Update a class" })
  @ApiResponse({ status: 200, type: SchoolClassResponseDto })
  async updateClass(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateSchoolClassSchema)) dto: UpdateSchoolClassDto,
  ): Promise<SchoolClassResponseDto> {
    return this.academicService.updateClass(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("classes/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes class deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a class without active sections" })
  @ApiResponse({ status: 200, type: AcademicDeleteResponseDto })
  async deleteClass(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicDeleteResponseDto> {
    return this.academicService.deleteClass(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Sections
  // =========================================================

  @Get("sections")
  @RequirePermission("academic.class.read")
  @ApiOperation({ summary: "List sections (optionally filtered by academic year or class)" })
  @ApiResponse({ status: 200, type: [SectionResponseDto] })
  async listSections(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListSectionsQuerySchema)) query: ListSectionsQueryDto,
  ): Promise<SectionResponseDto[]> {
    return this.academicService.listSections(req.user.schoolId, query);
  }

  @Post("sections")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes section creation to audit_logs")
  @ApiOperation({ summary: "Create a section" })
  @ApiResponse({ status: 201, type: SectionResponseDto })
  async createSection(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateSectionSchema)) dto: CreateSectionDto,
  ): Promise<SectionResponseDto> {
    return this.academicService.createSection(req.user.schoolId, req.user.userId, dto);
  }

  @Put("sections/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes section update to audit_logs")
  @ApiOperation({ summary: "Update a section" })
  @ApiResponse({ status: 200, type: SectionResponseDto })
  async updateSection(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateSectionSchema)) dto: UpdateSectionDto,
  ): Promise<SectionResponseDto> {
    return this.academicService.updateSection(req.user.schoolId, req.user.userId, id, dto);
  }

  @Put("sections/:id/teacher")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes section teacher assignment to audit_logs")
  @ApiOperation({ summary: "Assign or unassign the class teacher for a section" })
  @ApiResponse({ status: 200, type: SectionResponseDto })
  async assignSectionTeacher(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(AssignTeacherSchema)) dto: AssignTeacherDto,
  ): Promise<SectionResponseDto> {
    return this.academicService.assignSectionTeacher(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("sections/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes section deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a section without subject links" })
  @ApiResponse({ status: 200, type: AcademicDeleteResponseDto })
  async deleteSection(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicDeleteResponseDto> {
    return this.academicService.deleteSection(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Subjects & Section-Subjects
  // =========================================================

  @Get("subjects")
  @RequirePermission("academic.class.read")
  @ApiOperation({ summary: "List subjects" })
  @ApiResponse({ status: 200, type: [SubjectResponseDto] })
  async listSubjects(
    @Req() req: AuthenticatedRequest,
    @Query(new ZodValidationPipe(ListAcademicQuerySchema)) query: ListAcademicQueryDto,
  ): Promise<SubjectResponseDto[]> {
    return this.academicService.listSubjects(req.user.schoolId, query);
  }

  @Post("subjects")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes subject creation to audit_logs")
  @ApiOperation({ summary: "Create a subject" })
  @ApiResponse({ status: 201, type: SubjectResponseDto })
  async createSubject(
    @Req() req: AuthenticatedRequest,
    @Body(new ZodValidationPipe(CreateSubjectSchema)) dto: CreateSubjectDto,
  ): Promise<SubjectResponseDto> {
    return this.academicService.createSubject(req.user.schoolId, req.user.userId, dto);
  }

  @Put("subjects/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes subject update to audit_logs")
  @ApiOperation({ summary: "Update a subject" })
  @ApiResponse({ status: 200, type: SubjectResponseDto })
  async updateSubject(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(UpdateSubjectSchema)) dto: UpdateSubjectDto,
  ): Promise<SubjectResponseDto> {
    return this.academicService.updateSubject(req.user.schoolId, req.user.userId, id, dto);
  }

  @Delete("subjects/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes subject deletion to audit_logs")
  @ApiOperation({ summary: "Soft-delete a subject without active section links" })
  @ApiResponse({ status: 200, type: AcademicDeleteResponseDto })
  async deleteSubject(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicDeleteResponseDto> {
    return this.academicService.deleteSubject(req.user.schoolId, req.user.userId, id);
  }

  @Get("sections/:sectionId/subjects")
  @RequirePermission("academic.class.read")
  @ApiOperation({ summary: "List subjects and assigned teachers for a section" })
  @ApiResponse({ status: 200, type: [SectionSubjectResponseDto] })
  async listSectionSubjects(
    @Req() req: AuthenticatedRequest,
    @Param("sectionId") sectionId: string,
  ): Promise<SectionSubjectResponseDto[]> {
    return this.academicService.listSectionSubjects(req.user.schoolId, sectionId);
  }

  @Post("sections/:sectionId/subjects")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes section-subject link to audit_logs")
  @ApiOperation({ summary: "Link a subject (and optional teacher) to a section" })
  @ApiResponse({ status: 201, type: SectionSubjectResponseDto })
  async createSectionSubject(
    @Req() req: AuthenticatedRequest,
    @Param("sectionId") sectionId: string,
    @Body(new ZodValidationPipe(CreateSectionSubjectSchema)) dto: CreateSectionSubjectDto,
  ): Promise<SectionSubjectResponseDto> {
    return this.academicService.createSectionSubject(
      req.user.schoolId,
      req.user.userId,
      sectionId,
      dto,
    );
  }

  @Put("section-subjects/:id/teacher")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction(
    "AcademicService writes section-subject teacher assignment to audit_logs",
  )
  @ApiOperation({ summary: "Assign or unassign the teacher for a section subject" })
  @ApiResponse({ status: 200, type: SectionSubjectResponseDto })
  async assignSectionSubjectTeacher(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(AssignTeacherSchema)) dto: AssignTeacherDto,
  ): Promise<SectionSubjectResponseDto> {
    return this.academicService.assignSectionSubjectTeacher(
      req.user.schoolId,
      req.user.userId,
      id,
      dto,
    );
  }

  @Delete("section-subjects/:id")
  @RequirePermission("academic.class.write")
  @AuditHandledInTransaction("AcademicService writes section-subject unlink to audit_logs")
  @ApiOperation({ summary: "Soft-delete a section-subject link" })
  @ApiResponse({ status: 200, type: AcademicDeleteResponseDto })
  async deleteSectionSubject(
    @Req() req: AuthenticatedRequest,
    @Param("id") id: string,
  ): Promise<AcademicDeleteResponseDto> {
    return this.academicService.deleteSectionSubject(req.user.schoolId, req.user.userId, id);
  }

  // =========================================================
  // Teacher Picker (academic.class.write only)
  // =========================================================

  @Get("teachers")
  @RequirePermission("academic.class.write")
  @ApiOperation({ summary: "List active users holding the teacher role for assignment pickers" })
  @ApiResponse({ status: 200, type: [TeacherOptionDto] })
  async listTeachers(@Req() req: AuthenticatedRequest): Promise<TeacherOptionDto[]> {
    return this.academicService.listTeachers(req.user.schoolId);
  }
}
