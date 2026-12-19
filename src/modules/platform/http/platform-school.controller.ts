import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { FastifyRequest } from "fastify";
import { AuditHandledInTransaction } from "../../../common/decorators/audit.decorator";
import { RequirePermission } from "../../../common/decorators/require-permission.decorator";
import { PoliciesGuard } from "../../../common/guards/policies.guard";
import { ZodValidationPipe } from "../../../common/pipes/zod-validation.pipe";
import { JwtAuthGuard } from "../../identity/http/guards/jwt-auth.guard";
import { TenantContextInterceptor } from "../../identity/http/interceptors/tenant-context.interceptor";
import { PlatformSchoolService } from "../application/platform-school.service";
import { ToggleFeatureDto, toggleFeatureSchema } from "../domain/feature-catalog";
import {
  CreatePrincipalInviteDto,
  CreatePrincipalInviteSchema,
  CreateSchoolDto,
  CreateSchoolSchema,
  ListSchoolsQueryDto,
  ListSchoolsQuerySchema,
  PlatformPrincipalInviteResponseDto,
  PlatformReseedRolesResponseDto,
  PlatformSchoolListResponseDto,
  PlatformSchoolProvisionResponseDto,
  PlatformToggleFeatureResponseDto,
} from "../dto/platform-school.dto";
import { PlatformGuard } from "../guards/platform.guard";

interface AuthenticatedPlatformRequest extends FastifyRequest {
  user: {
    userId: string;
    schoolId: string;
    sessionId: string;
    scope: string;
  };
}

@ApiTags("Platform School Provisioning")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PlatformGuard, PoliciesGuard)
@UseInterceptors(TenantContextInterceptor)
@Controller("platform/schools")
export class PlatformSchoolController {
  constructor(private readonly platformSchoolService: PlatformSchoolService) {}

  @Get()
  @RequirePermission("read", "platform.school")
  @ApiOperation({ summary: "List active provisioned school tenants (paginated)" })
  @ApiResponse({
    status: 200,
    description: "Paginated active school list",
    type: PlatformSchoolListResponseDto,
  })
  async listSchools(
    @Query(new ZodValidationPipe(ListSchoolsQuerySchema)) query: ListSchoolsQueryDto,
    @Req() req: AuthenticatedPlatformRequest,
  ) {
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformSchoolService.listSchools(query, req.user.userId, {
      ip: clientIp,
      userAgent,
    });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission("create", "platform.school")
  @AuditHandledInTransaction(
    "School provisioning audited atomically inside platform_provision_school and PlatformAuditService",
  )
  @ApiOperation({
    summary: "Provision a new tenant school with SECURITY DEFINER and built-in roles",
  })
  @ApiResponse({
    status: 201,
    description: "School provisioned successfully",
    type: PlatformSchoolProvisionResponseDto,
  })
  @ApiResponse({ status: 400, description: "Validation error or reserved slug" })
  @ApiResponse({ status: 403, description: "Forbidden: platform administrative scope required" })
  @ApiResponse({ status: 409, description: "Conflict: school slug already exists" })
  async provisionSchool(
    @Body(new ZodValidationPipe(CreateSchoolSchema)) dto: CreateSchoolDto,
    @Req() req: AuthenticatedPlatformRequest,
  ) {
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformSchoolService.provisionSchool(dto, req.user.userId, {
      ip: clientIp,
      userAgent,
    });
  }

  @Post(":id/reseed-roles")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("update", "platform.school")
  @AuditHandledInTransaction(
    "Role reseed audited atomically inside withPlatformTenant and PlatformAuditService",
  )
  @ApiOperation({ summary: "Reseed/repair 12 built-in roles for a tenant school" })
  @ApiResponse({
    status: 200,
    description: "Roles reseeded successfully",
    type: PlatformReseedRolesResponseDto,
  })
  @ApiResponse({ status: 403, description: "Forbidden: platform administrative scope required" })
  @ApiResponse({ status: 404, description: "School not found" })
  async reseedRoles(@Param("id") id: string, @Req() req: AuthenticatedPlatformRequest) {
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformSchoolService.reseedRoles(id, req.user.userId, {
      ip: clientIp,
      userAgent,
    });
  }

  @Post(":id/invites")
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission("create", "platform.invite")
  @AuditHandledInTransaction(
    "Principal invite creation audited atomically inside withPlatformTenant",
  )
  @ApiOperation({ summary: "Create and dispatch principal onboarding invite for a tenant school" })
  @ApiResponse({
    status: 201,
    description: "Principal invitation request accepted",
    type: PlatformPrincipalInviteResponseDto,
  })
  @ApiResponse({ status: 400, description: "Validation error or invalid target school" })
  @ApiResponse({ status: 403, description: "Forbidden: platform administrative scope required" })
  @ApiResponse({ status: 404, description: "School not found" })
  async createInvite(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(CreatePrincipalInviteSchema)) dto: CreatePrincipalInviteDto,
    @Req() req: AuthenticatedPlatformRequest,
  ) {
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformSchoolService.createPrincipalInvite(id, req.user.userId, dto, {
      ip: clientIp,
      userAgent,
    });
  }

  @Put(":id/features/:featureKey")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("manage", "platform.plan")
  @AuditHandledInTransaction("Feature toggle audited atomically inside withPlatformTenant")
  @ApiOperation({ summary: "Enable or disable a feature flag for a tenant school" })
  @ApiResponse({
    status: 200,
    description: "Feature flag updated successfully",
    type: PlatformToggleFeatureResponseDto,
  })
  @ApiResponse({ status: 400, description: "Unknown feature key or invalid config schema" })
  @ApiResponse({ status: 403, description: "Forbidden: platform administrative scope required" })
  @ApiResponse({ status: 404, description: "School not found" })
  async toggleFeature(
    @Param("id") id: string,
    @Param("featureKey") featureKey: string,
    @Body(new ZodValidationPipe(toggleFeatureSchema)) dto: ToggleFeatureDto,
    @Req() req: AuthenticatedPlatformRequest,
  ) {
    const clientIp = req.ip || "127.0.0.1";
    const userAgent = req.headers["user-agent"];
    return this.platformSchoolService.toggleFeature(id, featureKey, req.user.userId, dto, {
      ip: clientIp,
      userAgent,
    });
  }
}
