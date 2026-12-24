import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { hmacHash } from "../../../common/utils/sanitization";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { FeatureCacheService } from "../../platform/domain/feature-cache.service";
import { FEATURE_CATALOG } from "../../platform/domain/feature-catalog";
import { PermissionCacheService } from "../domain/permission-cache.service";
import {
  BUILT_IN_ROLES,
  isPlatformPermission,
  PERMISSIONS_CATALOG,
  requiresTwoFactor,
  SYSTEM_PLATFORM_ROLES,
  TENANT_BUILT_IN_ROLES,
} from "../domain/permissions.catalog";
import { TokenService } from "../domain/token.service";
import type { CreateStaffInviteDto } from "../dto/invite.dto";
import type {
  AssignRoleDto,
  CloneRoleDto,
  CreateRoleDto,
  ListUsersQueryDto,
  UpdateRoleDto,
} from "../dto/role.dto";
import { AuthEmailNotificationService } from "../infra/auth-email-notification.service";
import { SessionRepository } from "../infra/session.repository";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADMIN_REQUIRED_PERMISSIONS = ["identity.role.assign", "tenancy.school.update"];
const CATALOG_PERMISSION_CODES = new Set(PERMISSIONS_CATALOG.map((p) => p.code));
const MAX_BLOCKED_PERMISSIONS = 50;

function sanitizeBlockedPermissions(codes: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const code of codes) {
    if (CATALOG_PERMISSION_CODES.has(code) && !seen.has(code)) {
      seen.add(code);
      result.push(code);
      if (result.length >= MAX_BLOCKED_PERMISSIONS) break;
    }
  }
  return result;
}

@Injectable()
export class RoleService {
  private readonly hmacSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: PermissionCacheService,
    private readonly tokenService: TokenService,
    private readonly authEmailNotificationService: AuthEmailNotificationService,
    private readonly sessionRepository: SessionRepository,
    private readonly config: AppConfigService,
    @Optional() private readonly featureCache?: FeatureCacheService,
  ) {
    this.hmacSecret = this.config.get("AUTH_LOG_HMAC_SECRET");
  }

  /**
   * Seeds all permissions from the canonical catalog into the global permissions catalog.
   */
  async seedGlobalPermissions(): Promise<number> {
    let count = 0;
    for (const item of PERMISSIONS_CATALOG) {
      await this.prisma.permission.upsert({
        where: { code: item.code },
        update: {
          module: item.module,
          description: item.description,
        },
        create: {
          code: item.code,
          module: item.module,
          description: item.description,
        },
      });
      count++;
    }
    return count;
  }

  /**
   * Idempotently seeds the 13 built-in system roles and their permission mappings for a school tenant.
   * Runs strictly under the school's tenant RLS context.
   */
  async seedBuiltInRolesForSchool(schoolId: string, actorUserId?: string): Promise<void> {
    await this.seedGlobalPermissions();

    const runSeed = async (tx: Prisma.TransactionClient) => {
      // Fetch all permission records from the global catalog
      const allPermissions = await tx.permission.findMany();
      const permMap = new Map(
        allPermissions.map((p: { code: string; id: string }) => [p.code, p.id]),
      );

      const rolesToSeed =
        schoolId === "00000000-0000-0000-0000-000000000001"
          ? SYSTEM_PLATFORM_ROLES
          : TENANT_BUILT_IN_ROLES;

      for (const builtIn of rolesToSeed) {
        // Upsert Role under school_id
        let role = await tx.role.findFirst({
          where: {
            schoolId,
            slug: builtIn.slug,
          },
        });

        if (!role) {
          role = await tx.role.create({
            data: {
              schoolId,
              name: builtIn.name,
              slug: builtIn.slug,
              description: builtIn.description,
              isSystem: true,
            },
          });
        } else {
          role = await tx.role.update({
            where: { id: role.id },
            data: {
              name: builtIn.name,
              description: builtIn.description,
              isSystem: true,
            },
          });
        }

        // Bind permissions to role
        for (const code of builtIn.permissions) {
          const permId = permMap.get(code);
          if (permId) {
            await tx.rolePermission.upsert({
              where: {
                schoolId_roleId_permissionId: {
                  schoolId,
                  roleId: role.id,
                  permissionId: permId,
                },
              },
              update: {},
              create: {
                schoolId,
                roleId: role.id,
                permissionId: permId,
              },
            });
          }
        }

        // Clean up stale permissions if built-in definition was trimmed
        const desiredPermIds = builtIn.permissions
          .map((code) => permMap.get(code))
          .filter((id): id is string => Boolean(id));

        await tx.rolePermission.deleteMany({
          where: {
            schoolId,
            roleId: role.id,
            permissionId: { notIn: desiredPermIds },
          },
        });
      }
    };

    if (actorUserId) {
      await this.prisma.withPlatformTenant(schoolId, runSeed, {
        operationName: "SEED_BUILT_IN_ROLES",
      });
    } else {
      await this.prisma.withTenant(schoolId, runSeed);
    }
  }

  /**
   * Locks a non-deleted role row FOR UPDATE inside an active transaction to enforce a
   * global roles-before-users lock hierarchy across all role mutations.
   */
  private async lockRoleForUpdate(
    tx: Prisma.TransactionClient,
    schoolId: string,
    roleId: string,
  ): Promise<void> {
    if (!UUID_REGEX.test(roleId)) {
      throw new NotFoundException("Role not found");
    }
    await tx.$queryRaw`
      SELECT id
      FROM roles
      WHERE id = ${roleId}::uuid AND school_id = ${schoolId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `;
  }

  /**
   * Retrieves effective permissions for a user within a school tenant.
   * Leverages Redis permission cache with fallback to PostgreSQL (reusing txClient when inside an open transaction).
   */
  async getEffectivePermissions(
    schoolId: string,
    userId: string,
    txClient?: Prisma.TransactionClient,
  ): Promise<string[]> {
    const cached = await this.cache.get(schoolId, userId);
    if (cached) {
      return cached;
    }

    const loadPermissions = async (tx: Prisma.TransactionClient): Promise<string[]> => {
      const user = await tx.user.findFirst({
        where: { id: userId, schoolId, isActive: true, deletedAt: null },
        include: {
          userRoles: {
            include: {
              role: {
                include: {
                  rolePermissions: {
                    include: {
                      permission: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!user) return [];

      const permSet = new Set<string>();
      for (const ur of user.userRoles) {
        if (ur.role && !ur.role.deletedAt) {
          for (const rp of ur.role.rolePermissions) {
            if (rp.permission?.code) {
              permSet.add(rp.permission.code);
            }
          }
        }
      }

      return Array.from(permSet);
    };

    const permissions = txClient
      ? await loadPermissions(txClient)
      : await this.prisma.withTenant(schoolId, loadPermissions);

    await this.cache.set(schoolId, userId, permissions);
    return permissions;
  }

  /**
   * Checks whether two-factor authentication is active for a user under tenant isolation.
   */
  async isTwoFactorEnabled(schoolId: string, userId: string): Promise<boolean> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const user = await tx.user.findFirst({
        where: { id: userId, schoolId, deletedAt: null },
        select: { isTwoFactorEnabled: true },
      });
      return user?.isTwoFactorEnabled ?? false;
    });
  }

  /**
   * Returns effective permissions and role slugs for the current authenticated user (for UI sidebar).
   */
  async getEffectivePermissionsForMe(
    schoolId: string,
    userId: string,
  ): Promise<{ permissions: string[]; roles: string[] }> {
    const permissions = await this.getEffectivePermissions(schoolId, userId);

    const roles = await this.prisma.withTenant(schoolId, async (tx) => {
      const userRoles = await tx.userRole.findMany({
        where: { schoolId, userId },
        include: { role: true },
      });
      return userRoles.filter((ur) => ur.role && !ur.role.deletedAt).map((ur) => ur.role.slug);
    });

    return { permissions, roles };
  }

  /**
   * Lists non-deleted users in a school tenant (paginated) under RLS.
   * Excludes soft-deleted users while counting both active and inactive users.
   * Returns only allowlisted directory fields and non-deleted role slugs.
   */
  async getUsers(schoolId: string, query: ListUsersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const search = query.search?.trim();

    return this.prisma.withTenant(schoolId, async (tx) => {
      let userRows: Array<{
        id: string;
        firstName: string;
        lastName: string;
        email: string;
        isActive: boolean;
        isTwoFactorEnabled: boolean;
        createdAt: Date;
      }>;
      let total: number;

      if (search) {
        const escaped = search.replace(/[\\%_]/g, "\\$&");
        const likePattern = `%${escaped}%`;

        const rawRows = await tx.$queryRaw<
          Array<{
            id: string;
            first_name: string;
            last_name: string;
            email: string;
            is_active: boolean;
            is_two_factor_enabled: boolean;
            created_at: Date;
          }>
        >`
          SELECT
            u.id,
            u.first_name,
            u.last_name,
            u.email::text AS email,
            u.is_active,
            u.is_two_factor_enabled,
            u.created_at
          FROM users u
          WHERE u.school_id = ${schoolId}::uuid
            AND u.deleted_at IS NULL
            AND (
              u.first_name ILIKE ${likePattern} ESCAPE '\\'
              OR u.last_name ILIKE ${likePattern} ESCAPE '\\'
              OR u.email::text ILIKE ${likePattern} ESCAPE '\\'
            )
          ORDER BY u.created_at DESC, u.id ASC
          LIMIT ${limit} OFFSET ${skip}
        `;

        const countRows = await tx.$queryRaw<Array<{ total: bigint }>>`
          SELECT COUNT(*)::bigint AS total
          FROM users u
          WHERE u.school_id = ${schoolId}::uuid
            AND u.deleted_at IS NULL
            AND (
              u.first_name ILIKE ${likePattern} ESCAPE '\\'
              OR u.last_name ILIKE ${likePattern} ESCAPE '\\'
              OR u.email::text ILIKE ${likePattern} ESCAPE '\\'
            )
        `;

        userRows = rawRows.map((row) => ({
          id: row.id,
          firstName: row.first_name,
          lastName: row.last_name,
          email: row.email,
          isActive: row.is_active,
          isTwoFactorEnabled: row.is_two_factor_enabled,
          createdAt: row.created_at,
        }));
        total = Number(countRows[0]?.total ?? 0);
      } else {
        const where: Prisma.UserWhereInput = {
          schoolId,
          deletedAt: null,
        };

        const [rows, count] = await Promise.all([
          tx.user.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "asc" }],
            skip,
            take: limit,
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              isActive: true,
              isTwoFactorEnabled: true,
              createdAt: true,
            },
          }),
          tx.user.count({ where }),
        ]);

        userRows = rows;
        total = count;
      }

      const userIds = userRows.map((u) => u.id);
      const roleSlugsByUserId = new Map<string, string[]>();

      if (userIds.length > 0) {
        const userRoles = await tx.userRole.findMany({
          where: {
            schoolId,
            userId: { in: userIds },
            role: { deletedAt: null },
          },
          select: {
            userId: true,
            role: {
              select: {
                slug: true,
                deletedAt: true,
              },
            },
          },
        });

        for (const ur of userRoles) {
          if (ur.role && !ur.role.deletedAt) {
            const list = roleSlugsByUserId.get(ur.userId) ?? [];
            list.push(ur.role.slug);
            roleSlugsByUserId.set(ur.userId, list);
          }
        }
        for (const list of roleSlugsByUserId.values()) {
          list.sort();
        }
      }

      return {
        items: userRows.map((u) => ({
          id: u.id,
          firstName: u.firstName,
          lastName: u.lastName,
          email: u.email,
          isActive: u.isActive,
          isTwoFactorEnabled: u.isTwoFactorEnabled,
          roleSlugs: roleSlugsByUserId.get(u.id) ?? [],
          createdAt: u.createdAt,
        })),
        total,
        page,
        limit,
      };
    });
  }

  /**
   * Lists all available system permissions in the global catalog.
   */
  async listPermissions(): Promise<
    Array<{ code: string; module: string; description: string | null }>
  > {
    return this.prisma.permission.findMany({
      select: {
        code: true,
        module: true,
        description: true,
      },
      orderBy: [{ module: "asc" }, { code: "asc" }],
    });
  }

  /**
   * Lists all roles in a school tenant.
   */
  async getRoles(schoolId: string) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const roles = await tx.role.findMany({
        where: { schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: {
              permission: true,
            },
          },
          _count: {
            select: {
              rolePermissions: true,
              userRoles: true,
            },
          },
        },
        orderBy: [{ isSystem: "desc" }, { name: "asc" }],
      });

      return roles.map((r) => {
        const permissions = r.rolePermissions.map((rp) => rp.permission.code);
        return {
          id: r.id,
          name: r.name,
          slug: r.slug,
          description: r.description,
          isSystem: r.isSystem,
          permissionsCount: r._count.rolePermissions,
          usersCount: r._count.userRoles,
          requires2Fa: requiresTwoFactor(permissions),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
        };
      });
    });
  }

  /**
   * Retrieves full details for a single role including its assigned permissions.
   */
  async getRole(schoolId: string, roleId: string) {
    if (!UUID_REGEX.test(roleId)) {
      throw new NotFoundException("Role not found");
    }
    return this.prisma.withTenant(schoolId, async (tx) => {
      const role = await tx.role.findFirst({
        where: { id: roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: {
              permission: true,
            },
          },
        },
      });

      if (!role) {
        throw new NotFoundException("Role not found");
      }

      const permissions = role.rolePermissions.map((rp) => rp.permission.code);
      return {
        id: role.id,
        name: role.name,
        slug: role.slug,
        description: role.description,
        isSystem: role.isSystem,
        permissions,
        requires2Fa: requiresTwoFactor(permissions),
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
      };
    });
  }

  /**
   * Creates a custom role with strict anti-escalation enforcement.
   */
  async createRole(schoolId: string, actorUserId: string, dto: CreateRoleDto) {
    // 1. Check for platform permissions
    if (dto.permissionCodes.some(isPlatformPermission)) {
      throw new ForbiddenException({
        code: ErrorCode.PLATFORM_PERMISSION_FORBIDDEN,
        message: "Platform permissions (platform.*) cannot be assigned to tenant roles",
      });
    }

    // 2. Anti-escalation check: actor must hold all permissions being granted
    const actorPerms = new Set(await this.getEffectivePermissions(schoolId, actorUserId));
    const missingPerms = dto.permissionCodes.filter((code) => !actorPerms.has(code));
    if (missingPerms.length > 0) {
      const blockedPermissions = sanitizeBlockedPermissions(missingPerms);
      throw new ForbiddenException({
        code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
        message: `Privilege escalation prevented: you do not possess permission '${missingPerms[0]}'`,
        ...(blockedPermissions.length > 0 ? { blockedPermissions } : {}),
      });
    }

    return this.prisma.withTenant(schoolId, async (tx) => {
      // Check slug uniqueness within school
      const existing = await tx.role.findFirst({
        where: { schoolId, slug: dto.slug, deletedAt: null },
      });
      if (existing) {
        throw new BadRequestException(`A role with slug '${dto.slug}' already exists`);
      }

      // Verify all requested permission codes exist in global catalog
      const permissions = await tx.permission.findMany({
        where: { code: { in: dto.permissionCodes } },
      });
      if (permissions.length !== dto.permissionCodes.length) {
        throw new BadRequestException("One or more permission codes are invalid");
      }

      const role = await tx.role.create({
        data: {
          schoolId,
          name: dto.name,
          slug: dto.slug,
          description: dto.description,
          isSystem: false,
        },
      });

      // Insert role permissions
      for (const p of permissions) {
        await tx.rolePermission.create({
          data: {
            schoolId,
            roleId: role.id,
            permissionId: p.id,
          },
        });
      }

      // Record audit log
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ROLE_CREATE",
          resource: "roles",
          resourceId: role.id,
          payload: {
            name: role.name,
            slug: role.slug,
            permissions: dto.permissionCodes,
          },
        },
      });

      return {
        id: role.id,
        name: role.name,
        slug: role.slug,
        description: role.description,
        isSystem: role.isSystem,
        permissions: dto.permissionCodes,
      };
    });
  }

  /**
   * Clones an existing role into a new custom role with anti-escalation enforcement.
   */
  async cloneRole(schoolId: string, actorUserId: string, sourceRoleId: string, dto: CloneRoleDto) {
    const sourceRole = await this.getRole(schoolId, sourceRoleId);

    // Anti-escalation check: actor must hold all permissions present in the source role
    const actorPerms = new Set(await this.getEffectivePermissions(schoolId, actorUserId));
    const missingClonePerms = sourceRole.permissions.filter((code) => !actorPerms.has(code));
    if (missingClonePerms.length > 0) {
      const blockedPermissions = sanitizeBlockedPermissions(missingClonePerms);
      throw new ForbiddenException({
        code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
        message: `Privilege escalation prevented: cannot clone role containing permission '${missingClonePerms[0]}' which you do not possess`,
        ...(blockedPermissions.length > 0 ? { blockedPermissions } : {}),
      });
    }

    return this.createRole(schoolId, actorUserId, {
      name: dto.name,
      slug: dto.slug,
      description: dto.description || `Cloned from ${sourceRole.name}`,
      permissionCodes: sourceRole.permissions,
    });
  }

  /**
   * Updates a custom role inside a single transaction, acquiring FOR UPDATE on the role row
   * before optimistic concurrency, self-role, escalation, and last-admin checks.
   */
  async updateRole(schoolId: string, actorUserId: string, roleId: string, dto: UpdateRoleDto) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockRoleForUpdate(tx, schoolId, roleId);

      const roleRecord = await tx.role.findFirst({
        where: { id: roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });
      if (!roleRecord) {
        throw new NotFoundException("Role not found");
      }

      const existingPermissions = roleRecord.rolePermissions.map((rp) => rp.permission.code);

      if (roleRecord.isSystem) {
        throw new ForbiddenException({
          code: ErrorCode.SYSTEM_ROLE_IMMUTABLE,
          message: "Built-in system roles cannot be modified",
        });
      }

      if (dto.expectedUpdatedAt !== undefined) {
        const expectedMs = Date.parse(dto.expectedUpdatedAt);
        const actualMs = roleRecord.updatedAt.getTime();
        if (Number.isNaN(expectedMs) || expectedMs !== actualMs) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Role has been modified by another administrator. Reload and try again.",
          });
        }
      }

      // Self-role edit protection: actor cannot edit their own assigned role
      const actorRoleRows = await tx.userRole.findMany({
        where: { schoolId, userId: actorUserId },
        select: { roleId: true },
      });
      if (actorRoleRows.some((r) => r.roleId === roleId)) {
        throw new ForbiddenException({
          code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
          message: "Privilege escalation prevented: you cannot modify your own assigned role",
        });
      }

      if (dto.permissionCodes) {
        if (dto.permissionCodes.some(isPlatformPermission)) {
          throw new ForbiddenException({
            code: ErrorCode.PLATFORM_PERMISSION_FORBIDDEN,
            message: "Platform permissions (platform.*) cannot be assigned to tenant roles",
          });
        }

        // Anti-escalation check
        const actorPerms = new Set(await this.getEffectivePermissions(schoolId, actorUserId, tx));
        const missingUpdatePerms = dto.permissionCodes.filter((code) => !actorPerms.has(code));
        if (missingUpdatePerms.length > 0) {
          const blockedPermissions = sanitizeBlockedPermissions(missingUpdatePerms);
          throw new ForbiddenException({
            code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
            message: `Privilege escalation prevented: you do not possess permission '${missingUpdatePerms[0]}'`,
            ...(blockedPermissions.length > 0 ? { blockedPermissions } : {}),
          });
        }
      }

      // Row lock active users to prevent race with last-admin removal
      await tx.$queryRaw`SELECT id FROM users WHERE school_id = ${schoolId}::uuid AND is_active = true ORDER BY id FOR UPDATE`;

      // Last-admin guard if permissions are changing
      if (dto.permissionCodes) {
        const grantsAdmin = ADMIN_REQUIRED_PERMISSIONS.every((p) =>
          existingPermissions.includes(p),
        );
        const willGrantAdmin = ADMIN_REQUIRED_PERMISSIONS.every((p) =>
          dto.permissionCodes!.includes(p),
        );

        if (grantsAdmin && !willGrantAdmin) {
          const remainingAdmins = await this.countOtherActiveAdmins(tx, schoolId, roleId);
          if (remainingAdmins <= 0) {
            throw new BadRequestException({
              code: ErrorCode.CANNOT_REMOVE_LAST_ADMIN,
              message:
                "Cannot modify role: this would leave the school with zero active administrators (CANNOT_REMOVE_LAST_ADMIN)",
            });
          }
        }
      }

      await tx.role.update({
        where: { id: roleId },
        data: {
          name: dto.name,
          description: dto.description,
        },
      });

      if (dto.permissionCodes) {
        const permissions = await tx.permission.findMany({
          where: { code: { in: dto.permissionCodes } },
        });

        // Delete existing and insert new
        await tx.rolePermission.deleteMany({
          where: { schoolId, roleId },
        });

        for (const p of permissions) {
          await tx.rolePermission.create({
            data: {
              schoolId,
              roleId,
              permissionId: p.id,
            },
          });
        }
      }

      // Find all users assigned to this role and evict their permission cache
      const assignedUsers = await tx.userRole.findMany({
        where: { schoolId, roleId },
        select: { userId: true },
      });
      const userIds = assignedUsers.map((u) => u.userId);
      await this.cache.evictUsers(schoolId, userIds);

      // Audit log
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ROLE_UPDATE",
          resource: "roles",
          resourceId: roleId,
          payload: {
            name: dto.name,
            permissions: dto.permissionCodes,
          },
        },
      });

      const updated = await tx.role.findFirst({
        where: { id: roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });

      return {
        id: updated!.id,
        name: updated!.name,
        slug: updated!.slug,
        description: updated!.description,
        isSystem: updated!.isSystem,
        permissions: updated!.rolePermissions.map((rp) => rp.permission.code),
        createdAt: updated!.createdAt,
        updatedAt: updated!.updatedAt,
      };
    });
  }

  /**
   * Deletes a custom role, preventing deletion of system roles or roles currently in use.
   * Acquires locks in canonical order: role row first, then active user rows.
   */
  async deleteRole(schoolId: string, actorUserId: string, roleId: string): Promise<void> {
    await this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockRoleForUpdate(tx, schoolId, roleId);

      const roleRecord = await tx.role.findFirst({
        where: { id: roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });
      if (!roleRecord) {
        throw new NotFoundException("Role not found");
      }

      if (roleRecord.isSystem) {
        throw new ForbiddenException({
          code: ErrorCode.SYSTEM_ROLE_IMMUTABLE,
          message: "Built-in system roles cannot be deleted",
        });
      }

      const rolePermissions = roleRecord.rolePermissions.map((rp) => rp.permission.code);

      // Row lock active users
      await tx.$queryRaw`SELECT id FROM users WHERE school_id = ${schoolId}::uuid AND is_active = true ORDER BY id FOR UPDATE`;

      // Check last-admin guard if role has admin permissions
      const grantsAdmin =
        roleRecord.slug === "principal" ||
        ADMIN_REQUIRED_PERMISSIONS.every((p) => rolePermissions.includes(p));
      if (grantsAdmin) {
        const remainingAdmins = await this.countOtherActiveAdmins(tx, schoolId, roleId);
        if (remainingAdmins <= 0) {
          throw new BadRequestException({
            code: ErrorCode.CANNOT_REMOVE_LAST_ADMIN,
            message:
              "Cannot delete role: this would leave the school with zero active administrators (CANNOT_REMOVE_LAST_ADMIN)",
          });
        }
      }

      const assignedUsers = await tx.userRole.findMany({
        where: { schoolId, roleId },
        select: { userId: true },
      });
      const userIds = assignedUsers.map((u) => u.userId);

      await tx.rolePermission.deleteMany({
        where: { schoolId, roleId },
      });

      await tx.userRole.deleteMany({
        where: { schoolId, roleId },
      });

      await tx.role.delete({
        where: { id: roleId },
      });

      if (userIds.length > 0) {
        await this.cache.evictUsers(schoolId, userIds);
      }

      // Audit log
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ROLE_DELETE",
          resource: "roles",
          resourceId: roleId,
          payload: { name: roleRecord.name, slug: roleRecord.slug },
        },
      });
    });
  }

  /**
   * Assigns a role to a user with anti-escalation and self-assignment prohibition.
   * Acquires locks in canonical order: role row first, then target user row.
   */
  async assignRole(schoolId: string, actorUserId: string, dto: AssignRoleDto) {
    if (actorUserId === dto.userId) {
      throw new ForbiddenException({
        code: ErrorCode.CANNOT_SELF_ASSIGN_ROLE,
        message:
          "Privilege escalation prevented: you cannot assign roles to yourself (CANNOT_SELF_ASSIGN_ROLE)",
      });
    }

    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockRoleForUpdate(tx, schoolId, dto.roleId);

      const roleRecord = await tx.role.findFirst({
        where: { id: dto.roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });
      if (!roleRecord) {
        throw new NotFoundException("Role not found");
      }

      const rolePermissions = roleRecord.rolePermissions.map((rp) => rp.permission.code);

      // Anti-escalation check: actor must possess all permissions of the role being assigned
      const actorPerms = new Set(await this.getEffectivePermissions(schoolId, actorUserId, tx));
      const missingAssignPerms = rolePermissions.filter((code) => !actorPerms.has(code));
      if (missingAssignPerms.length > 0) {
        const blockedPermissions = sanitizeBlockedPermissions(missingAssignPerms);
        throw new ForbiddenException({
          code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
          message: `Privilege escalation prevented: cannot assign role containing permission '${missingAssignPerms[0]}' which you do not possess`,
          ...(blockedPermissions.length > 0 ? { blockedPermissions } : {}),
        });
      }

      if (!UUID_REGEX.test(dto.userId)) {
        throw new NotFoundException("Target user not found in this school");
      }
      await tx.$queryRaw`
        SELECT id
        FROM users
        WHERE id = ${dto.userId}::uuid AND school_id = ${schoolId}::uuid AND deleted_at IS NULL
        FOR UPDATE
      `;

      const user = await tx.user.findFirst({
        where: { id: dto.userId, schoolId, deletedAt: null },
      });
      if (!user) {
        throw new NotFoundException("Target user not found in this school");
      }
      if (!user.isActive) {
        throw new BadRequestException("Cannot assign role to a deactivated user");
      }

      const userRole = await tx.userRole.upsert({
        where: {
          schoolId_userId_roleId: {
            schoolId,
            userId: dto.userId,
            roleId: dto.roleId,
          },
        },
        update: {},
        create: {
          schoolId,
          userId: dto.userId,
          roleId: dto.roleId,
        },
      });

      // Evict target user cache immediately
      await this.cache.evictUser(schoolId, dto.userId);

      // Audit log
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ROLE_ASSIGN",
          resource: "user_roles",
          resourceId: userRole.id,
          payload: {
            targetUserId: dto.userId,
            roleId: dto.roleId,
            roleName: roleRecord.name,
          },
        },
      });

      return { success: true };
    });
  }

  /**
   * Unassigns a role from a user with last-admin lockout protection and row locking.
   * Acquires locks in canonical order: role row first, then active user rows.
   */
  async unassignRole(schoolId: string, actorUserId: string, dto: AssignRoleDto) {
    if (!UUID_REGEX.test(dto.userId)) {
      throw new NotFoundException("Target user not found in this school");
    }
    return this.prisma.withTenant(schoolId, async (tx) => {
      await this.lockRoleForUpdate(tx, schoolId, dto.roleId);

      const roleRecord = await tx.role.findFirst({
        where: { id: dto.roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });
      if (!roleRecord) {
        throw new NotFoundException("Role not found");
      }

      const rolePermissions = roleRecord.rolePermissions.map((rp) => rp.permission.code);

      // Row lock active users to prevent race condition leaving 0 admins
      await tx.$queryRaw`SELECT id FROM users WHERE school_id = ${schoolId}::uuid AND is_active = true ORDER BY id FOR UPDATE`;

      const grantsAdmin =
        roleRecord.slug === "principal" ||
        ADMIN_REQUIRED_PERMISSIONS.every((p) => rolePermissions.includes(p));

      if (grantsAdmin) {
        // Count active admins if this role assignment is removed
        const activeAdmins = await this.getActiveAdminUserIds(tx, schoolId);
        // If target user is an admin and the ONLY admin, refuse!
        if (activeAdmins.includes(dto.userId) && activeAdmins.length <= 1) {
          throw new BadRequestException({
            code: ErrorCode.CANNOT_REMOVE_LAST_ADMIN,
            message:
              "Cannot unassign role: this user is the last active administrator of the school (CANNOT_REMOVE_LAST_ADMIN)",
          });
        }
      }

      await tx.userRole.deleteMany({
        where: {
          schoolId,
          userId: dto.userId,
          roleId: dto.roleId,
        },
      });

      // Evict target user cache immediately
      await this.cache.evictUser(schoolId, dto.userId);

      // Audit log
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "ROLE_UNASSIGN",
          resource: "user_roles",
          resourceId: `${dto.userId}:${dto.roleId}`,
          payload: {
            targetUserId: dto.userId,
            roleId: dto.roleId,
            roleName: roleRecord.name,
          },
        },
      });

      return { success: true };
    });
  }

  /**
   * Deactivates a user with last-admin lockout protection and row locking.
   * Acquires locks in canonical order: role rows (FOR SHARE) first, then active user rows (FOR UPDATE).
   */
  async deactivateUser(schoolId: string, actorUserId: string, targetUserId: string) {
    if (!UUID_REGEX.test(targetUserId)) {
      throw new NotFoundException("Target user not found in this school");
    }
    return this.prisma.withTenant(schoolId, async (tx) => {
      // Lock tenant role rows before locking user rows to preserve roles-then-users lock order
      await tx.$queryRaw`SELECT id FROM roles WHERE school_id = ${schoolId}::uuid AND deleted_at IS NULL ORDER BY id FOR SHARE`;

      // Row lock active users to prevent race condition leaving 0 admins
      await tx.$queryRaw`SELECT id FROM users WHERE school_id = ${schoolId}::uuid AND is_active = true ORDER BY id FOR UPDATE`;

      const user = await tx.user.findFirst({
        where: { id: targetUserId, schoolId, deletedAt: null },
      });
      if (!user) {
        throw new NotFoundException("Target user not found in this school");
      }

      if (!user.isActive) {
        return { success: true, message: "User is already inactive" };
      }

      const activeAdmins = await this.getActiveAdminUserIds(tx, schoolId);
      if (activeAdmins.includes(targetUserId) && activeAdmins.length <= 1) {
        throw new BadRequestException({
          code: ErrorCode.CANNOT_REMOVE_LAST_ADMIN,
          message:
            "Cannot deactivate user: this user is the last active administrator of the school (CANNOT_REMOVE_LAST_ADMIN)",
        });
      }

      await tx.user.update({
        where: { id: targetUserId },
        data: { isActive: false },
      });

      // Evict target user cache immediately
      await this.cache.evictUser(schoolId, targetUserId);

      // Audit log
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "USER_DEACTIVATE",
          resource: "users",
          resourceId: targetUserId,
          payload: { targetUserId },
        },
      });

      return { success: true };
    });
  }

  /**
   * Helper: Counts active admins excluding a specific role being modified/deleted.
   */
  private async countOtherActiveAdmins(
    tx: any,
    schoolId: string,
    excludedRoleId: string,
  ): Promise<number> {
    const adminRoles = await tx.role.findMany({
      where: {
        schoolId,
        id: { not: excludedRoleId },
        deletedAt: null,
      },
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });

    const validAdminRoleIds = adminRoles
      .filter(
        (r: any) =>
          r.slug === "principal" ||
          ADMIN_REQUIRED_PERMISSIONS.every((p) =>
            r.rolePermissions.some((rp: any) => rp.permission?.code === p),
          ),
      )
      .map((r: any) => r.id);

    if (!validAdminRoleIds.length) return 0;

    const activeAdminUsers = await tx.userRole.findMany({
      where: {
        schoolId,
        roleId: { in: validAdminRoleIds },
        user: { isActive: true, deletedAt: null },
      },
      select: { userId: true },
      distinct: ["userId"],
    });

    return activeAdminUsers.length;
  }

  /**
   * Helper: Returns list of user IDs who currently hold admin status.
   */
  private async getActiveAdminUserIds(tx: any, schoolId: string): Promise<string[]> {
    const adminRoles = await tx.role.findMany({
      where: { schoolId, deletedAt: null },
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });

    const validAdminRoleIds = adminRoles
      .filter(
        (r: any) =>
          r.slug === "principal" ||
          ADMIN_REQUIRED_PERMISSIONS.every((p) =>
            r.rolePermissions.some((rp: any) => rp.permission?.code === p),
          ),
      )
      .map((r: any) => r.id);

    if (!validAdminRoleIds.length) return [];

    const activeAdminUsers = await tx.userRole.findMany({
      where: {
        schoolId,
        roleId: { in: validAdminRoleIds },
        user: { isActive: true, deletedAt: null },
      },
      select: { userId: true },
      distinct: ["userId"],
    });

    return activeAdminUsers.map((u: any) => u.userId);
  }

  /**
   * Issues an onboarding invitation for a staff member within the school tenant.
   * Disallows invitations for principal, student, and parent roles.
   * Enforces the anti-escalation subset rule (actor must possess all permissions of target role).
   * Dispatches email via Mailpit with fragment link (#token=...).
   * Records audit in audit_logs with personal fields logged as "[CHANGED]".
   */
  async createStaffInvite(
    schoolId: string,
    actorUserId: string,
    dto: CreateStaffInviteDto,
    meta: { ip: string; userAgent?: string },
  ) {
    const FORBIDDEN_INVITE_ROLES = ["principal", "student", "parent"];

    return this.prisma.withTenant(schoolId, async (tx) => {
      // 1. Resolve role under tenant context
      const role = await tx.role.findFirst({
        where: { id: dto.roleId, schoolId, deletedAt: null },
        include: {
          rolePermissions: {
            include: { permission: true },
          },
        },
      });

      if (!role) {
        throw new NotFoundException("Role not found");
      }

      if (FORBIDDEN_INVITE_ROLES.includes(role.slug)) {
        throw new ForbiddenException(`Invitations cannot be issued for ${role.slug} role.`);
      }

      // 2. Anti-escalation subset rule: actor must hold all permissions of target role
      const actorPerms = new Set(await this.getEffectivePermissions(schoolId, actorUserId, tx));
      const missingInvitePerms = role.rolePermissions
        .map((rp) => rp.permission?.code)
        .filter((code): code is string => Boolean(code) && !actorPerms.has(code));
      if (missingInvitePerms.length > 0) {
        const blockedPermissions = sanitizeBlockedPermissions(missingInvitePerms);
        throw new ForbiddenException({
          code: ErrorCode.PRIVILEGE_ESCALATION_PREVENTED,
          message: `Privilege escalation prevented: target role contains permission '${missingInvitePerms[0]}' which you do not possess`,
          ...(blockedPermissions.length > 0 ? { blockedPermissions } : {}),
        });
      }

      // 3. Resolve school for email notifications
      const school = await tx.school.findFirst({
        where: { id: schoolId, deletedAt: null },
      });
      if (!school) {
        throw new NotFoundException("School not found");
      }

      if (dto.staffProfileId) {
        const staffProfile = await tx.staffProfile.findFirst({
          where: { id: dto.staffProfileId, schoolId, deletedAt: null },
          select: { id: true, userId: true },
        });
        if (!staffProfile) {
          throw new NotFoundException("Staff profile not found");
        }
        if (staffProfile.userId) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Staff profile is already linked to a user",
          });
        }
      }

      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      // 4. Generic non-enumerating response when email already exists (identical shape & message)
      const existingUser = await tx.user.findFirst({
        where: { schoolId, email: dto.email, deletedAt: null },
      });
      if (existingUser) {
        return {
          email: dto.email,
          expiresAt,
          message: "If eligible, an invitation has been dispatched.",
        };
      }

      // 5. Generate compound token
      const rawToken = this.tokenService.generateLifecycleToken();
      const tokenHash = this.tokenService.hashToken(rawToken);
      const compoundToken = this.tokenService.buildCompoundLifecycleToken(schoolId, rawToken);

      // 6. Create invite record
      const invite = await tx.schoolInvite.create({
        data: {
          schoolId,
          roleId: role.id,
          staffProfileId: dto.staffProfileId ?? null,
          email: dto.email,
          firstName: dto.firstName || null,
          lastName: dto.lastName || null,
          tokenHash,
          invitedByUserId: actorUserId,
          expiresAt,
        },
      });

      // 7. Audit log in tenant audit_logs inside the same transaction with personal fields as "[CHANGED]"
      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "TENANCY.INVITE_CREATE",
          resource: "SCHOOL_INVITE",
          resourceId: invite.id,
          payload: {
            roleId: role.id,
            roleSlug: role.slug,
            email: "[CHANGED]",
            firstName: "[CHANGED]",
            lastName: "[CHANGED]",
            fields: ["email", "firstName", "lastName"],
            ipHmac: hmacHash(meta.ip || "127.0.0.1", this.hmacSecret),
          },
        },
      });

      // 8. Dispatch invite email with fragment link
      await this.authEmailNotificationService.sendInviteEmail(
        dto.email,
        compoundToken,
        school.name,
        role.name,
      );

      return {
        email: dto.email,
        expiresAt,
        message: "If eligible, an invitation has been dispatched.",
      };
    });
  }

  /**
   * Lists all catalog feature flags for the authenticated school tenant under RLS.
   * Any feature without a DB row defaults to disabled (isEnabled: false).
   */
  async getSchoolFeatures(schoolId: string) {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const rows = await tx.schoolFeature.findMany({
        where: { schoolId },
        select: {
          featureKey: true,
          isEnabled: true,
          config: true,
          updatedAt: true,
        },
      });

      const byKey = new Map(rows.map((r) => [r.featureKey, r]));
      return FEATURE_CATALOG.map((featureKey) => {
        const row = byKey.get(featureKey);
        return {
          featureKey,
          isEnabled: row?.isEnabled ?? false,
          config: row?.config ?? null,
          updatedAt: row?.updatedAt ?? null,
        };
      });
    });
  }

  /**
   * Lists only the enabled feature keys for the authenticated school tenant.
   * Uses FeatureCacheService (15-minute TTL staleness bound; BACKLOG 29 applies) with RLS DB fallback.
   */
  async getEnabledSchoolFeatures(schoolId: string): Promise<{ enabledFeatures: string[] }> {
    const cached = await this.featureCache?.get(schoolId);
    if (cached !== null && cached !== undefined) {
      return { enabledFeatures: cached };
    }

    const enabledFeatures = await this.prisma.withTenant(schoolId, async (tx) => {
      const rows = await tx.schoolFeature.findMany({
        where: { schoolId, isEnabled: true },
        select: { featureKey: true },
        orderBy: { featureKey: "asc" },
      });
      return rows.map((r) => r.featureKey);
    });

    await this.featureCache?.set(schoolId, enabledFeatures);
    return { enabledFeatures };
  }
}
