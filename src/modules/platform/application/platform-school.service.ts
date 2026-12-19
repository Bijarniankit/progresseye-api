import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  SYSTEM_TENANT_ID,
  TenantContextService,
} from "../../../common/request-context/tenant-context.service";
import { hmacHash } from "../../../common/utils/sanitization";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { RoleService } from "../../identity/application/role.service";
import { TokenService } from "../../identity/domain/token.service";
import { AuthEmailNotificationService } from "../../identity/infra/auth-email-notification.service";
import { FeatureCacheService } from "../domain/feature-cache.service";
import {
  FEATURE_CATALOG,
  isValidFeatureKey,
  type ToggleFeatureDto,
} from "../domain/feature-catalog";
import type {
  CreatePrincipalInviteDto,
  CreateSchoolDto,
  ListSchoolsQueryDto,
} from "../dto/platform-school.dto";
import { PlatformAuditService } from "./platform-audit.service";

@Injectable()
export class PlatformSchoolService {
  private readonly logger = new Logger(PlatformSchoolService.name);
  private readonly hmacSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly roleService: RoleService,
    private readonly platformAuditService: PlatformAuditService,
    private readonly config: AppConfigService,
    private readonly tenantContext: TenantContextService,
    private readonly tokenService: TokenService,
    private readonly authEmailNotificationService: AuthEmailNotificationService,
    @Optional() private readonly featureCache?: FeatureCacheService,
  ) {
    this.hmacSecret = this.config.get("AUTH_LOG_HMAC_SECRET");
  }

  /**
   * Provisions a new school tenant via the PostgreSQL SECURITY DEFINER function platform_provision_school.
   * Then seeds the 12 tenant built-in roles under tenant RLS via withPlatformTenant.
   */
  async provisionSchool(
    dto: CreateSchoolDto,
    actorUserId: string,
    meta: { ip: string; userAgent?: string },
  ) {
    const clientIpHmac = hmacHash(meta.ip || "127.0.0.1", this.hmacSecret);
    const userAgentVal = meta.userAgent || "";

    return this.tenantContext.run(
      {
        schoolId: SYSTEM_TENANT_ID,
        userId: actorUserId,
        isPlatform: true,
        clientIpHash: clientIpHmac,
      },
      async () => {
        let newSchoolId = "";

        try {
          await this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`
              SELECT
                set_config('app.current_user_id', ${actorUserId}, true),
                set_config('app.client_ip_hash', ${clientIpHmac}, true),
                set_config('app.user_agent', ${userAgentVal}, true)
            `;

            const rows = await tx.$queryRaw<{ school_id: string }[]>`
              SELECT platform_provision_school(
                ${dto.slug},
                ${dto.name},
                ${dto.organizationId ? dto.organizationId : null}::uuid
              ) AS school_id
            `;

            const firstRow = rows && rows[0];
            if (!firstRow || !firstRow.school_id) {
              throw new Error("platform_provision_school did not return a valid school UUID.");
            }

            newSchoolId = firstRow.school_id;
          });
        } catch (error: any) {
          const message = error?.message || String(error);
          if (message.includes("SLUG_ALREADY_EXISTS")) {
            throw new ConflictException(`School with slug "${dto.slug}" already exists.`);
          }
          if (message.includes("RESERVED_SLUG")) {
            throw new BadRequestException(`Slug "${dto.slug}" is a reserved system identifier.`);
          }
          if (message.includes("INVALID_SLUG") || message.includes("INVALID_NAME")) {
            throw new BadRequestException(message);
          }
          this.logger.error({
            event: "platform_provision_school_failed",
            error: message,
            slug: dto.slug,
          });
          throw error;
        }

        // App-level role seeding via withPlatformTenant
        await this.roleService.seedBuiltInRolesForSchool(newSchoolId, actorUserId);

        // Link subscription_plan_id and seed school_features from subscription_plans.default_features
        const targetPlanSlug = dto.planSlug ?? "starter";
        const plan = await this.prisma.subscriptionPlan?.findFirst({
          where: { slug: targetPlanSlug, isActive: true },
        });
        if (dto.planSlug && !plan) {
          throw new BadRequestException(`Unknown or inactive subscription plan "${dto.planSlug}".`);
        }
        if (plan) {
          const defaultFeatures = Array.isArray(plan.defaultFeatures)
            ? (plan.defaultFeatures as string[])
            : [];
          await this.prisma.withPlatformTenant(
            newSchoolId,
            async (tx) => {
              await tx.school.update({
                where: { id: newSchoolId },
                data: { subscriptionPlanId: plan.id },
              });
              for (const featureKey of defaultFeatures) {
                if (isValidFeatureKey(featureKey)) {
                  await tx.schoolFeature.upsert({
                    where: { schoolId_featureKey: { schoolId: newSchoolId, featureKey } },
                    update: { isEnabled: true, updatedByUserId: actorUserId },
                    create: {
                      schoolId: newSchoolId,
                      featureKey,
                      isEnabled: true,
                      updatedByUserId: actorUserId,
                    },
                  });
                }
              }
            },
            { operationName: "PLATFORM_SCHOOL_PLAN_SEED", clientIpHash: clientIpHmac },
          );
        }

        await this.platformAuditService.recordEvent({
          actorUserId,
          action: "PLATFORM_SCHOOL_PROVISION_COMPLETE",
          resource: "schools",
          resourceId: newSchoolId,
          payload: {
            schoolId: newSchoolId,
            slug: dto.slug,
            fields: ["name", "slug", "roles"],
          },
          clientIp: meta.ip,
          userAgent: meta.userAgent,
        });

        return {
          id: newSchoolId,
          name: dto.name,
          slug: dto.slug,
          organizationId: dto.organizationId ?? null,
        };
      },
    );
  }

  /**
   * Reseeds/repairs the 12 tenant built-in roles for a provisioned school.
   * Useful if initial role seeding failed or after schema catalog migrations.
   */
  async reseedRoles(
    schoolId: string,
    actorUserId: string,
    meta: { ip: string; userAgent?: string },
  ) {
    const clientIpHmac = hmacHash(meta.ip || "127.0.0.1", this.hmacSecret);

    return this.tenantContext.run(
      {
        schoolId: SYSTEM_TENANT_ID,
        userId: actorUserId,
        isPlatform: true,
        clientIpHash: clientIpHmac,
      },
      async () => {
        const school = await this.prisma.school.findUnique({
          where: { id: schoolId },
        });

        if (!school) {
          throw new NotFoundException(`School with ID ${schoolId} not found.`);
        }

        await this.roleService.seedBuiltInRolesForSchool(schoolId, actorUserId);

        await this.platformAuditService.recordEvent({
          actorUserId,
          action: "PLATFORM_SCHOOL_RESEED_ROLES",
          resource: "schools",
          resourceId: schoolId,
          payload: {
            schoolId,
            slug: school.slug,
            fields: ["roles"],
          },
          clientIp: meta.ip,
          userAgent: meta.userAgent,
        });

        return {
          success: true,
          schoolId,
          reseededRoles: 12,
        };
      },
    );
  }

  /**
   * Dispatches an onboarding invitation for the principal of a provisioned school.
   * Dispatches email via Mailpit with fragment token link.
   * Records audit in platform_audit_logs with personal fields logged as "[CHANGED]".
   */
  async createPrincipalInvite(
    schoolId: string,
    actorUserId: string,
    dto: CreatePrincipalInviteDto,
    meta: { ip: string; userAgent?: string },
  ) {
    this.tenantContext.validateTenantId(schoolId);
    if (schoolId === SYSTEM_TENANT_ID) {
      throw new BadRequestException("Invitations cannot be issued for system-platform tenant.");
    }

    return this.tenantContext.run(
      {
        schoolId: SYSTEM_TENANT_ID,
        userId: actorUserId,
        isPlatform: true,
        clientIpHash: hmacHash(meta.ip || "127.0.0.1", this.hmacSecret),
      },
      async () => {
        return this.prisma.withPlatformTenant(
          schoolId,
          async (tx) => {
            const school = await tx.school.findFirst({
              where: { id: schoolId, deletedAt: null },
            });
            if (!school || school.id === SYSTEM_TENANT_ID) {
              throw new NotFoundException(`School with ID ${schoolId} not found.`);
            }

            const principalRole = await tx.role.findFirst({
              where: { schoolId, slug: "principal", deletedAt: null },
            });
            if (!principalRole) {
              throw new BadRequestException("Principal role not found for school.");
            }

            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

            // Generic response when email already exists to prevent enumeration
            const existingUser = await tx.user.findFirst({
              where: { schoolId, email: dto.email, deletedAt: null },
            });
            if (existingUser) {
              return {
                message: "If eligible, an invitation has been dispatched.",
                email: dto.email,
                expiresAt,
              };
            }

            const rawToken = this.tokenService.generateLifecycleToken();
            const tokenHash = this.tokenService.hashToken(rawToken);
            const compoundToken = this.tokenService.buildCompoundLifecycleToken(schoolId, rawToken);

            const invite = await tx.schoolInvite.create({
              data: {
                schoolId,
                roleId: principalRole.id,
                email: dto.email,
                firstName: dto.firstName || null,
                lastName: dto.lastName || null,
                tokenHash,
                invitedByUserId: actorUserId,
                expiresAt,
              },
            });

            await this.platformAuditService.recordEvent({
              actorUserId,
              action: "PLATFORM_SCHOOL_INVITE_CREATE",
              resource: "school_invites",
              resourceId: invite.id,
              payload: {
                schoolId,
                role: "principal",
                email: "[CHANGED]",
                firstName: "[CHANGED]",
                lastName: "[CHANGED]",
                fields: ["email", "firstName", "lastName"],
              },
              clientIp: meta.ip,
              userAgent: meta.userAgent,
            });

            await this.authEmailNotificationService.sendInviteEmail(
              dto.email,
              compoundToken,
              school.name,
              "Principal",
            );

            return {
              email: dto.email,
              expiresAt,
              message: "If eligible, an invitation has been dispatched.",
            };
          },
          { operationName: "CREATE_PRINCIPAL_INVITE" },
        );
      },
    );
  }

  /**
   * Toggles a feature flag for a school under platform scope and evicts Redis feature cache.
   * Audited inside platform_audit_logs; Redis eviction failure rolls back the DB transaction.
   */
  async toggleFeature(
    schoolId: string,
    featureKey: string,
    actorUserId: string,
    dto: ToggleFeatureDto,
    meta: { ip: string; userAgent?: string },
  ) {
    if (!isValidFeatureKey(featureKey)) {
      throw new BadRequestException(`Unknown feature key "${featureKey}".`);
    }

    const clientIpHmac = hmacHash(meta.ip || "127.0.0.1", this.hmacSecret);

    return this.tenantContext.run(
      {
        schoolId: SYSTEM_TENANT_ID,
        userId: actorUserId,
        isPlatform: true,
        clientIpHash: clientIpHmac,
      },
      async () => {
        return this.prisma.withPlatformTenant(
          schoolId,
          async (tx) => {
            const school = await tx.school.findFirst({
              where: { id: schoolId, deletedAt: null },
            });
            if (!school) {
              throw new NotFoundException(`School with ID ${schoolId} not found.`);
            }

            const feature = await tx.schoolFeature.upsert({
              where: { schoolId_featureKey: { schoolId, featureKey } },
              update: {
                isEnabled: dto.isEnabled,
                ...(dto.config !== undefined
                  ? { config: dto.config as Prisma.InputJsonValue }
                  : {}),
                updatedByUserId: actorUserId,
              },
              create: {
                schoolId,
                featureKey,
                isEnabled: dto.isEnabled,
                config: (dto.config ?? Prisma.JsonNull) as Prisma.InputJsonValue,
                updatedByUserId: actorUserId,
              },
            });

            // Platform audit payload contains IDs and field names only
            await this.platformAuditService.recordEvent({
              actorUserId,
              action: "PLATFORM_SCHOOL_FEATURE_TOGGLE",
              resource: "school_features",
              resourceId: schoolId,
              payload: {
                schoolId,
                featureKey,
                fields: ["isEnabled", ...(dto.config !== undefined ? ["config"] : [])],
              },
              clientIp: meta.ip,
              userAgent: meta.userAgent,
            });

            // 13a semantics: if Redis cache eviction fails, throw to roll back DB transaction
            if (this.featureCache) {
              await this.featureCache.evictSchoolFeatures(schoolId);
            }

            return {
              id: feature.id,
              schoolId: feature.schoolId,
              featureKey: feature.featureKey,
              isEnabled: feature.isEnabled,
              config: feature.config,
              updatedAt: feature.updatedAt,
            };
          },
          { operationName: "PLATFORM_SCHOOL_FEATURE_TOGGLE", clientIpHash: clientIpHmac },
        );
      },
    );
  }

  /**
   * Lists provisioned school tenants across tenants (paginated) as progresseye_app.
   * Clears app.current_school_id inside the transaction so schools_tenant_isolation
   * exposes active schools under FORCE RLS while excluding SYSTEM_TENANT_ID.
   * Reads each returned school's school_features under withPlatformTenant (bounded page max 100)
   * and returns all five canonical feature keys in fixed catalog order.
   */
  async listSchools(
    query: ListSchoolsQueryDto,
    actorUserId: string,
    meta: { ip: string; userAgent?: string },
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    const pageResult = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_school_id', '', true)`;

      if (search) {
        const escaped = search.replace(/[\\%_]/g, "\\$&");
        const likePattern = `%${escaped}%`;

        const rows = await tx.$queryRaw<
          Array<{
            id: string;
            name: string;
            slug: string;
            is_active: boolean;
            created_at: Date;
            plan_slug: string | null;
            plan_name: string | null;
          }>
        >`
          SELECT
            s.id,
            s.name,
            s.slug,
            s.is_active,
            s.created_at,
            sp.slug AS plan_slug,
            sp.name AS plan_name
          FROM schools s
          LEFT JOIN subscription_plans sp ON sp.id = s.subscription_plan_id
          WHERE s.id <> ${SYSTEM_TENANT_ID}::uuid
            AND s.deleted_at IS NULL
            AND s.is_active = true
            AND (s.name ILIKE ${likePattern} ESCAPE '\\' OR s.slug ILIKE ${likePattern} ESCAPE '\\')
          ORDER BY s.created_at DESC, s.id ASC
          LIMIT ${limit} OFFSET ${skip}
        `;

        const countRows = await tx.$queryRaw<Array<{ total: bigint }>>`
          SELECT COUNT(*)::bigint AS total
          FROM schools s
          WHERE s.id <> ${SYSTEM_TENANT_ID}::uuid
            AND s.deleted_at IS NULL
            AND s.is_active = true
            AND (s.name ILIKE ${likePattern} ESCAPE '\\' OR s.slug ILIKE ${likePattern} ESCAPE '\\')
        `;

        return {
          items: rows.map((row) => ({
            id: row.id,
            name: row.name,
            slug: row.slug,
            plan:
              row.plan_slug && row.plan_name ? { slug: row.plan_slug, name: row.plan_name } : null,
            isActive: row.is_active,
            createdAt: row.created_at,
          })),
          total: Number(countRows[0]?.total ?? 0),
          page,
          limit,
        };
      }

      const where: Prisma.SchoolWhereInput = {
        id: { not: SYSTEM_TENANT_ID },
        deletedAt: null,
        isActive: true,
      };

      const [rows, total] = await Promise.all([
        tx.school.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip,
          take: limit,
          select: {
            id: true,
            name: true,
            slug: true,
            isActive: true,
            createdAt: true,
            subscriptionPlan: {
              select: {
                slug: true,
                name: true,
              },
            },
          },
        }),
        tx.school.count({ where }),
      ]);

      return {
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          slug: row.slug,
          plan: row.subscriptionPlan ?? null,
          isActive: row.isActive,
          createdAt: row.createdAt,
        })),
        total,
        page,
        limit,
      };
    });

    if (pageResult.items.length === 0) {
      return {
        ...pageResult,
        items: [],
      };
    }

    const clientIpHash = hmacHash(meta.ip || "127.0.0.1", this.hmacSecret);
    const featureMapBySchool = new Map<string, Map<string, boolean>>();
    const BATCH_SIZE = 10;

    await this.tenantContext.run(
      {
        schoolId: SYSTEM_TENANT_ID,
        userId: actorUserId,
        isPlatform: true,
        clientIpHash,
      },
      async () => {
        for (let i = 0; i < pageResult.items.length; i += BATCH_SIZE) {
          const batch = pageResult.items.slice(i, i + BATCH_SIZE);
          const batchResults = await Promise.all(
            batch.map(async (school) => {
              const rows = await this.prisma.withPlatformTenant(
                school.id,
                async (tx) =>
                  tx.schoolFeature.findMany({
                    where: { schoolId: school.id },
                    select: { featureKey: true, isEnabled: true },
                  }),
                { operationName: "PLATFORM_SCHOOL_FEATURES_READ", clientIpHash, skipAudit: true },
              );
              const perSchoolMap = new Map<string, boolean>();
              for (const row of rows) {
                perSchoolMap.set(row.featureKey, row.isEnabled);
              }
              return [school.id, perSchoolMap] as const;
            }),
          );
          for (const [id, perSchoolMap] of batchResults) {
            featureMapBySchool.set(id, perSchoolMap);
          }
        }
      },
    );

    return {
      ...pageResult,
      items: pageResult.items.map((item) => {
        const schoolFeatures = featureMapBySchool.get(item.id);
        return {
          ...item,
          features: FEATURE_CATALOG.map((featureKey) => ({
            featureKey,
            isEnabled: schoolFeatures?.get(featureKey) ?? false,
          })),
        };
      }),
    };
  }
}
