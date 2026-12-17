import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from "@nestjs/common";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { PermissionCacheService } from "../domain/permission-cache.service";
import { TokenService } from "../domain/token.service";
import { AuthEmailNotificationService } from "../infra/auth-email-notification.service";
import { SessionRepository } from "../infra/session.repository";
import { RoleService } from "./role.service";

describe("RoleService", () => {
  let service: RoleService;
  let mockPrisma: any;
  let mockCache: jest.Mocked<PermissionCacheService>;
  let mockTokenService: any;
  let mockEmailNotification: any;
  let mockSessionRepo: any;
  let mockConfig: any;

  const schoolId = "11111111-1111-4111-8111-111111111111";
  const actorUserId = "22222222-2222-4222-8222-222222222222";
  const targetUserId = "33333333-3333-4333-8333-333333333333";
  const ownRoleId = "44444444-4444-4111-8111-444444444401";
  const targetRoleId = "44444444-4444-4111-8111-444444444402";
  const principalRoleId = "44444444-4444-4111-8111-444444444403";
  const customAdminId = "44444444-4444-4111-8111-444444444404";
  const customAdminRoleId = "44444444-4444-4111-8111-444444444405";
  const customTeacherId = "44444444-4444-4111-8111-444444444406";
  const role1Id = "44444444-4444-4111-8111-444444444407";
  const customRole1Id = "44444444-4444-4111-8111-444444444408";

  beforeEach(() => {
    mockCache = {
      get: jest.fn(),
      set: jest.fn(),
      evictUser: jest.fn(),
      evictUsers: jest.fn(),
    } as unknown as jest.Mocked<PermissionCacheService>;

    mockTokenService = {
      generateLifecycleToken: jest.fn().mockReturnValue("mock-raw-token"),
      hashToken: jest.fn().mockReturnValue("mock-token-hash"),
      buildCompoundLifecycleToken: jest.fn().mockReturnValue(`${schoolId}.mock-raw-token`),
    };

    mockEmailNotification = {
      sendInviteEmail: jest.fn().mockResolvedValue(undefined),
    };

    mockSessionRepo = {
      findSchoolInviteByTokenHash: jest.fn(),
      consumeInviteAndCreateUser: jest.fn(),
      recordAuditLog: jest.fn().mockResolvedValue(undefined),
    };

    mockConfig = {
      get: jest.fn().mockReturnValue("test-hmac-secret-32-chars-long"),
    };

    mockPrisma = {
      school: {
        findFirst: jest.fn(),
      },
      permission: {
        upsert: jest.fn(),
        findMany: jest.fn().mockResolvedValue([
          { id: "p1", code: "identity.role.create", module: "identity" },
          { id: "p2", code: "identity.role.read", module: "identity" },
          { id: "p3", code: "identity.role.assign", module: "identity" },
          { id: "p4", code: "tenancy.school.update", module: "tenancy" },
        ]),
      },
      role: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn().mockImplementation((args: any) => ({
          id: args.where?.id || "role-updated",
          ...args.data,
        })),
        delete: jest.fn(),
      },
      rolePermission: {
        upsert: jest.fn(),
        create: jest.fn(),
        deleteMany: jest.fn(),
      },
      userRole: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
      },
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
        count: jest.fn(),
        update: jest.fn().mockImplementation((args: any) => ({
          id: args.where?.id || targetUserId,
          ...args.data,
        })),
      },
      schoolInvite: {
        create: jest.fn(),
      },
      auditLog: {
        create: jest.fn(),
      },
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(),
      withTenant: jest.fn().mockImplementation(async (_sId: string, fn: any) => fn(mockPrisma)),
    };

    service = new RoleService(
      mockPrisma as unknown as PrismaService,
      mockCache,
      mockTokenService,
      mockEmailNotification,
      mockSessionRepo,
      mockConfig,
    );
  });

  describe("seedGlobalPermissions", () => {
    it("should upsert all permissions from the catalog", async () => {
      const count = await service.seedGlobalPermissions();
      expect(count).toBeGreaterThan(20);
      expect(mockPrisma.permission.upsert).toHaveBeenCalled();
    });
  });

  describe("seedBuiltInRolesForSchool (Idempotency)", () => {
    it("should seed 13 built-in roles under tenant context idempotently", async () => {
      mockPrisma.role.findFirst.mockResolvedValue(null);
      mockPrisma.role.create.mockImplementation((args: any) => ({
        id: "role-" + args.data.slug,
        ...args.data,
      }));

      await service.seedBuiltInRolesForSchool(schoolId);
      expect(mockPrisma.withTenant).toHaveBeenCalledWith(schoolId, expect.any(Function));

      // Test running a second time (idempotency check)
      mockPrisma.role.findFirst.mockImplementation((args: any) => ({
        id: "role-" + args.where.slug,
        schoolId,
        slug: args.where.slug,
      }));
      await service.seedBuiltInRolesForSchool(schoolId);
      expect(mockPrisma.role.update).toHaveBeenCalled();
    });
  });

  describe("getEffectivePermissions", () => {
    it("should return cached permissions when cache hit occurs", async () => {
      mockCache.get.mockResolvedValue(["identity.role.read"]);

      const perms = await service.getEffectivePermissions(schoolId, actorUserId);
      expect(perms).toEqual(["identity.role.read"]);
      expect(mockPrisma.withTenant).not.toHaveBeenCalled();
    });

    it("should reuse provided txClient without opening a second withTenant transaction", async () => {
      mockCache.get.mockResolvedValue(null);
      const mockTx = {
        user: {
          findFirst: jest.fn().mockResolvedValue({
            id: actorUserId,
            userRoles: [
              {
                role: {
                  deletedAt: null,
                  rolePermissions: [{ permission: { code: "identity.role.read" } }],
                },
              },
            ],
          }),
        },
      } as any;

      const perms = await service.getEffectivePermissions(schoolId, actorUserId, mockTx);
      expect(perms).toEqual(["identity.role.read"]);
      expect(mockPrisma.withTenant).not.toHaveBeenCalled();
      expect(mockTx.user.findFirst).toHaveBeenCalled();
    });

    it("should query database on cache miss and store in cache", async () => {
      mockCache.get.mockResolvedValue(null);
      mockPrisma.user.findFirst.mockResolvedValue({
        id: actorUserId,
        schoolId,
        userRoles: [
          {
            role: {
              deletedAt: null,
              rolePermissions: [
                { permission: { code: "identity.role.read" } },
                { permission: { code: "identity.role.create" } },
              ],
            },
          },
        ],
      });

      const perms = await service.getEffectivePermissions(schoolId, actorUserId);
      expect(perms).toEqual(["identity.role.read", "identity.role.create"]);
      expect(mockCache.set).toHaveBeenCalledWith(schoolId, actorUserId, perms);
    });
  });

  describe("Anti-Escalation Engine", () => {
    it("should reject creating role with platform.* permissions", async () => {
      await expect(
        service.createRole(schoolId, actorUserId, {
          name: "Attacker Role",
          slug: "attacker",
          permissionCodes: ["platform.school.create"],
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject creating role with permissions the actor lacks", async () => {
      mockCache.get.mockResolvedValue(["identity.role.read"]);

      await expect(
        service.createRole(schoolId, actorUserId, {
          name: "Elevated Role",
          slug: "elevated",
          permissionCodes: ["identity.role.create", "identity.role.delete"],
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject self-assignment of roles", async () => {
      await expect(
        service.assignRole(schoolId, actorUserId, {
          userId: actorUserId,
          roleId: role1Id,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject editing actor's own assigned role", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: ownRoleId,
        schoolId,
        name: "Custom Teacher",
        isSystem: false,
        rolePermissions: [],
      });

      mockPrisma.userRole.findMany.mockResolvedValue([{ roleId: ownRoleId }]);

      await expect(
        service.updateRole(schoolId, actorUserId, ownRoleId, {
          name: "Hacked Role",
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject assigning a role containing permissions the actor lacks", async () => {
      mockCache.get.mockResolvedValue(["identity.role.read"]); // Actor only has read

      mockPrisma.role.findFirst.mockResolvedValue({
        id: targetRoleId,
        schoolId,
        name: "Admin Role",
        isSystem: false,
        rolePermissions: [{ permission: { code: "identity.role.assign" } }],
      });

      await expect(
        service.assignRole(schoolId, actorUserId, {
          userId: targetUserId,
          roleId: targetRoleId,
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe("Last-Admin Lockout Guard", () => {
    it("should prevent unassigning the last active admin of the school", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: principalRoleId,
        slug: "principal",
        name: "Principal",
        isSystem: true,
        rolePermissions: [
          { permission: { code: "identity.role.assign" } },
          { permission: { code: "tenancy.school.update" } },
        ],
      });

      // Exactly 1 active admin exists in school
      mockPrisma.role.findMany.mockResolvedValue([
        {
          id: principalRoleId,
          slug: "principal",
          rolePermissions: [
            { permission: { code: "identity.role.assign" } },
            { permission: { code: "tenancy.school.update" } },
          ],
        },
      ]);

      mockPrisma.userRole.findMany.mockResolvedValue([{ userId: targetUserId }]);

      await expect(
        service.unassignRole(schoolId, actorUserId, {
          userId: targetUserId,
          roleId: principalRoleId,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("should prevent updating an admin role to strip permissions when no other admin exists", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: customAdminId,
        slug: "custom-admin",
        name: "Custom Admin",
        isSystem: false,
        rolePermissions: [
          { permission: { code: "identity.role.assign" } },
          { permission: { code: "tenancy.school.update" } },
        ],
      });

      mockPrisma.userRole.findMany
        .mockResolvedValueOnce([]) // Actor does not hold this role
        .mockResolvedValueOnce([]); // Other active admins query returns 0

      mockPrisma.role.findMany.mockResolvedValue([]); // No other admin roles

      // Actor has all permissions
      mockCache.get.mockResolvedValue([
        "identity.role.assign",
        "tenancy.school.update",
        "identity.role.read",
      ]);

      await expect(
        service.updateRole(schoolId, actorUserId, customAdminId, {
          permissionCodes: ["identity.role.read"], // Stripping admin permissions
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("should prevent deactivating the last active admin of the school", async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: targetUserId,
        schoolId,
        isActive: true,
      });

      // targetUserId is the only active admin
      mockPrisma.role.findMany.mockResolvedValue([
        {
          id: principalRoleId,
          slug: "principal",
          rolePermissions: [
            { permission: { code: "identity.role.assign" } },
            { permission: { code: "tenancy.school.update" } },
          ],
        },
      ]);
      mockPrisma.userRole.findMany.mockResolvedValue([{ userId: targetUserId }]);

      await expect(service.deactivateUser(schoolId, actorUserId, targetUserId)).rejects.toThrow(
        BadRequestException,
      );
    });

    it("should prevent deleting an admin role when no other active admin exists", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: customAdminRoleId,
        slug: "custom-admin",
        name: "Custom Admin",
        isSystem: false,
        rolePermissions: [
          { permission: { code: "identity.role.assign" } },
          { permission: { code: "tenancy.school.update" } },
        ],
      });

      mockPrisma.userRole.findMany.mockResolvedValue([]); // 0 assigned users
      mockPrisma.role.findMany.mockResolvedValue([]); // No other admin roles

      await expect(service.deleteRole(schoolId, actorUserId, customAdminRoleId)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe("Permission Cache Eviction on Mutations", () => {
    it("should evict cached permissions for assigned users on role delete", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: customTeacherId,
        slug: "custom-teacher",
        name: "Custom Teacher",
        isSystem: false,
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });

      mockPrisma.userRole.findMany.mockResolvedValue([{ userId: "user-1" }, { userId: "user-2" }]);

      await service.deleteRole(schoolId, actorUserId, customTeacherId);
      expect(mockCache.evictUsers).toHaveBeenCalledWith(schoolId, ["user-1", "user-2"]);
    });

    it("should evict cached permissions for target user on role assign and unassign", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: role1Id,
        name: "Viewer",
        slug: "viewer",
        isSystem: false,
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });
      mockPrisma.user.findFirst.mockResolvedValue({
        id: targetUserId,
        schoolId,
        isActive: true,
      });
      mockPrisma.userRole.upsert.mockResolvedValue({ id: "ur-1" });
      mockCache.get.mockResolvedValue(["identity.role.read"]); // Actor perms

      // 1. Assign
      await service.assignRole(schoolId, actorUserId, {
        userId: targetUserId,
        roleId: role1Id,
      });
      expect(mockCache.evictUser).toHaveBeenCalledWith(schoolId, targetUserId);

      // 2. Unassign
      await service.unassignRole(schoolId, actorUserId, {
        userId: targetUserId,
        roleId: role1Id,
      });
      expect(mockCache.evictUser).toHaveBeenCalledWith(schoolId, targetUserId);
    });

    it("should evict cached permissions for target user on user deactivation", async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: targetUserId,
        schoolId,
        isActive: true,
      });
      // Another admin exists
      mockPrisma.role.findMany.mockResolvedValue([
        {
          id: principalRoleId,
          slug: "principal",
          rolePermissions: [],
        },
      ]);
      mockPrisma.userRole.findMany.mockResolvedValue([
        { userId: targetUserId },
        { userId: actorUserId }, // 2 admins
      ]);

      await service.deactivateUser(schoolId, actorUserId, targetUserId);
      expect(mockCache.evictUser).toHaveBeenCalledWith(schoolId, targetUserId);
    });

    it("should evict cached permissions for all users holding role on role permission update", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: customRole1Id,
        name: "Custom Role",
        slug: "custom-role",
        isSystem: false,
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });
      mockPrisma.userRole.findMany
        .mockResolvedValueOnce([]) // Actor does not hold role
        .mockResolvedValueOnce([{ userId: "user-a" }, { userId: "user-b" }]); // Assigned users

      mockCache.get.mockResolvedValue(["identity.role.read", "identity.role.create"]); // Actor perms

      await service.updateRole(schoolId, actorUserId, customRole1Id, {
        permissionCodes: ["identity.role.read", "identity.role.create"],
      });

      expect(mockCache.evictUsers).toHaveBeenCalledWith(schoolId, ["user-a", "user-b"]);
    });
  });

  describe("isTwoFactorEnabled()", () => {
    it("should return false if user not found", async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);
      const res = await service.isTwoFactorEnabled(schoolId, "unknown-user");
      expect(res).toBe(false);
    });

    it("should return true if user has 2FA enabled", async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ isTwoFactorEnabled: true });
      const res = await service.isTwoFactorEnabled(schoolId, actorUserId);
      expect(res).toBe(true);
    });

    it("should return false if user has 2FA disabled", async () => {
      mockPrisma.user.findFirst.mockResolvedValue({ isTwoFactorEnabled: false });
      const res = await service.isTwoFactorEnabled(schoolId, actorUserId);
      expect(res).toBe(false);
    });
  });

  describe("createStaffInvite()", () => {
    it("should reject inviting the principal role", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-principal",
        slug: "principal",
        rolePermissions: [],
      });

      await expect(
        service.createStaffInvite(
          schoolId,
          actorUserId,
          {
            email: "staff@example.com",
            firstName: "Bob",
            lastName: "Jones",
            roleId: "role-principal",
          },
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject inviting student role", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-student",
        slug: "student",
        rolePermissions: [],
      });

      await expect(
        service.createStaffInvite(
          schoolId,
          actorUserId,
          {
            email: "staff@example.com",
            firstName: "Bob",
            lastName: "Jones",
            roleId: "role-student",
          },
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should reject inviting parent role", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-parent",
        slug: "parent",
        rolePermissions: [],
      });

      await expect(
        service.createStaffInvite(
          schoolId,
          actorUserId,
          {
            email: "staff@example.com",
            firstName: "Bob",
            lastName: "Jones",
            roleId: "role-parent",
          },
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should enforce anti-escalation when actor lacks permissions held by target role", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-accountant",
        slug: "accountant",
        name: "Accountant",
        rolePermissions: [{ permission: { code: "finance.fee.manage" } }],
      });
      // Actor only has role.read, lacks finance.fee.manage
      mockCache.get.mockResolvedValue(["identity.role.read"]);

      await expect(
        service.createStaffInvite(
          schoolId,
          actorUserId,
          {
            email: "staff@example.com",
            firstName: "Bob",
            lastName: "Jones",
            roleId: "role-accountant",
          },
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it("should return generic message if user already exists", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-teacher",
        slug: "teacher",
        name: "Teacher",
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });
      mockCache.get.mockResolvedValue(["identity.role.read"]);
      mockPrisma.school.findFirst.mockResolvedValue({ id: schoolId, name: "Greenwood Academy" });
      mockPrisma.user.findFirst.mockResolvedValue({ id: "existing-user" });

      const res = await service.createStaffInvite(
        schoolId,
        actorUserId,
        {
          email: "existing@example.com",
          firstName: "Bob",
          lastName: "Jones",
          roleId: "role-teacher",
        },
        { ip: "127.0.0.1" },
      );

      expect(Object.keys(res).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(res.message).toBe("If eligible, an invitation has been dispatched.");
      expect(mockPrisma.schoolInvite.create).not.toHaveBeenCalled();
    });

    it("should return identical key set and message for new vs existing email on staff invite", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-teacher",
        slug: "teacher",
        name: "Teacher",
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });
      mockCache.get.mockResolvedValue(["identity.role.read"]);
      mockPrisma.school.findFirst.mockResolvedValue({ id: schoolId, name: "Greenwood Academy" });

      mockPrisma.user.findFirst.mockResolvedValueOnce({ id: "existing-user" });
      const existingRes = await service.createStaffInvite(
        schoolId,
        actorUserId,
        { email: "existing@example.com", roleId: "role-teacher" },
        { ip: "127.0.0.1" },
      );

      mockPrisma.user.findFirst.mockResolvedValueOnce(null);
      mockPrisma.schoolInvite.create.mockResolvedValue({ id: "invite-789" });
      const newRes = await service.createStaffInvite(
        schoolId,
        actorUserId,
        { email: "newuser@example.com", roleId: "role-teacher" },
        { ip: "127.0.0.1" },
      );

      expect(Object.keys(existingRes).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(Object.keys(newRes).sort()).toEqual(Object.keys(existingRes).sort());
      expect(newRes.message).toBe(existingRes.message);
    });

    it("should create staff invite, send email, and log audit event for valid invitation", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: "role-teacher",
        slug: "teacher",
        name: "Teacher",
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });
      mockCache.get.mockResolvedValue(["identity.role.read"]);
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.school.findFirst.mockResolvedValue({ id: schoolId, name: "Greenwood Academy" });
      mockPrisma.schoolInvite.create.mockResolvedValue({ id: "invite-456" });

      const res = await service.createStaffInvite(
        schoolId,
        actorUserId,
        {
          email: "teacher@example.com",
          firstName: "Bob",
          lastName: "Jones",
          roleId: "role-teacher",
        },
        { ip: "127.0.0.1" },
      );

      expect(Object.keys(res).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(res.message).toBe("If eligible, an invitation has been dispatched.");
      expect(mockPrisma.schoolInvite.create).toHaveBeenCalled();
      expect(mockEmailNotification.sendInviteEmail).toHaveBeenCalledWith(
        "teacher@example.com",
        `${schoolId}.mock-raw-token`,
        "Greenwood Academy",
        "Teacher",
      );
      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          schoolId,
          userId: actorUserId,
          action: "TENANCY.INVITE_CREATE",
          resourceId: "invite-456",
          payload: expect.objectContaining({
            email: "[CHANGED]",
            firstName: "[CHANGED]",
            lastName: "[CHANGED]",
          }),
        }),
      });
    });
  });

  describe("getEnabledSchoolFeatures()", () => {
    it("should return only enabled feature keys from DB on cache miss and return [] when none exist", async () => {
      mockPrisma.schoolFeature = {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([
            { featureKey: "biometric_attendance" },
            { featureKey: "transport_gps" },
          ])
          .mockResolvedValueOnce([]),
      };

      const res1 = await service.getEnabledSchoolFeatures(schoolId);
      expect(res1).toEqual({ enabledFeatures: ["biometric_attendance", "transport_gps"] });
      expect(mockPrisma.schoolFeature.findMany).toHaveBeenCalledWith({
        where: { schoolId, isEnabled: true },
        select: { featureKey: true },
        orderBy: { featureKey: "asc" },
      });

      const res2 = await service.getEnabledSchoolFeatures(schoolId);
      expect(res2).toEqual({ enabledFeatures: [] });
    });
  });

  describe("updateRole() optimistic concurrency & assignRole() deactivated user guard", () => {
    it("should throw NotFoundException (404) for non-UUID roleId across updateRole, deleteRole, assignRole, and unassignRole", async () => {
      await expect(
        service.updateRole(schoolId, actorUserId, "not-a-uuid", { name: "X" }),
      ).rejects.toThrow(NotFoundException);
      await expect(service.deleteRole(schoolId, actorUserId, "not-a-uuid")).rejects.toThrow(
        NotFoundException,
      );
      await expect(
        service.assignRole(schoolId, actorUserId, { userId: targetUserId, roleId: "not-a-uuid" }),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.unassignRole(schoolId, actorUserId, { userId: targetUserId, roleId: "not-a-uuid" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw ConflictException (409) when expectedUpdatedAt does not match updatedAt millisecond timestamp", async () => {
      const actualDate = new Date("2026-12-17T10:00:00.123Z");
      mockPrisma.role.findFirst.mockResolvedValue({
        id: customRole1Id,
        name: "Custom",
        slug: "custom",
        isSystem: false,
        updatedAt: actualDate,
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });

      await expect(
        service.updateRole(schoolId, actorUserId, customRole1Id, {
          name: "Renamed",
          expectedUpdatedAt: "2026-12-17T09:59:59.000Z",
        }),
      ).rejects.toThrow(ConflictException);
    });

    it("should allow updateRole when expectedUpdatedAt matches updatedAt at millisecond precision", async () => {
      const actualDate = new Date("2026-12-17T10:00:00.123Z");
      mockPrisma.role.findFirst
        .mockResolvedValueOnce({
          id: customRole1Id,
          name: "Custom",
          slug: "custom",
          isSystem: false,
          updatedAt: actualDate,
          rolePermissions: [{ permission: { code: "identity.role.read" } }],
        })
        .mockResolvedValueOnce({
          id: customRole1Id,
          name: "Custom Renamed",
          slug: "custom",
          description: null,
          isSystem: false,
          createdAt: actualDate,
          updatedAt: new Date("2026-12-17T10:00:05.000Z"),
          rolePermissions: [{ permission: { code: "identity.role.read" } }],
        });
      mockPrisma.userRole.findMany.mockResolvedValue([]);

      const updated = await service.updateRole(schoolId, actorUserId, customRole1Id, {
        name: "Custom Renamed",
        expectedUpdatedAt: "2026-12-17T10:00:00.123+00:00",
      });
      expect(updated.name).toBe("Custom Renamed");
    });

    it("should reject assignRole for a deactivated user with BadRequestException", async () => {
      mockPrisma.role.findFirst.mockResolvedValue({
        id: role1Id,
        name: "Teacher",
        slug: "teacher",
        isSystem: true,
        rolePermissions: [{ permission: { code: "identity.role.read" } }],
      });
      mockCache.get.mockResolvedValue(["identity.role.read"]);
      mockPrisma.user.findFirst.mockResolvedValue({
        id: targetUserId,
        schoolId,
        isActive: false,
      });

      await expect(
        service.assignRole(schoolId, actorUserId, { userId: targetUserId, roleId: role1Id }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe("getUsers() & catalog/list DTO projections", () => {
    it("listPermissions should select only code, module, and description without id or createdAt", async () => {
      mockPrisma.permission.findMany.mockResolvedValue([
        { code: "identity.role.read", module: "identity", description: "Read roles" },
      ]);
      const perms = await service.listPermissions();
      expect(mockPrisma.permission.findMany).toHaveBeenCalledWith({
        select: { code: true, module: true, description: true },
        orderBy: [{ module: "asc" }, { code: "asc" }],
      });
      expect(perms).toEqual([
        { code: "identity.role.read", module: "identity", description: "Read roles" },
      ]);
    });

    it("getRoles should include updatedAt alongside createdAt on each role list item", async () => {
      const createdAt = new Date("2026-12-17T08:00:00.000Z");
      const updatedAt = new Date("2026-12-17T09:00:00.000Z");
      mockPrisma.role.findMany.mockResolvedValue([
        {
          id: "role-1",
          name: "Principal",
          slug: "principal",
          description: null,
          isSystem: true,
          createdAt,
          updatedAt,
          rolePermissions: [{ permission: { code: "identity.role.read" } }],
          _count: { rolePermissions: 1, userRoles: 1 },
        },
      ]);
      const roles = await service.getRoles(schoolId);
      expect(roles[0]?.updatedAt).toEqual(updatedAt);
    });

    it("should return allowlisted fields, exclude soft-deleted roles, and count both active and inactive users", async () => {
      const created1 = new Date("2026-12-17T08:00:00.000Z");
      const created2 = new Date("2026-12-17T07:00:00.000Z");
      mockPrisma.user.findMany.mockResolvedValue([
        {
          id: "u-1",
          firstName: "Alice",
          lastName: "Admin",
          email: "alice@school.edu",
          isActive: true,
          isTwoFactorEnabled: true,
          createdAt: created1,
        },
        {
          id: "u-2",
          firstName: "Bob",
          lastName: "Inactive",
          email: "bob@school.edu",
          isActive: false,
          isTwoFactorEnabled: false,
          createdAt: created2,
        },
      ]);
      mockPrisma.user.count.mockResolvedValue(2);
      mockPrisma.userRole.findMany.mockResolvedValue([
        { userId: "u-1", role: { slug: "principal", deletedAt: null } },
        { userId: "u-1", role: { slug: "deleted-role", deletedAt: new Date() } },
        { userId: "u-2", role: { slug: "teacher", deletedAt: null } },
      ]);

      const res = await service.getUsers(schoolId, { page: 1, limit: 20 });
      expect(res.total).toBe(2);
      expect(res.page).toBe(1);
      expect(res.limit).toBe(20);
      expect(res.items).toHaveLength(2);
      expect(Object.keys(res.items[0]!).sort()).toEqual([
        "createdAt",
        "email",
        "firstName",
        "id",
        "isActive",
        "isTwoFactorEnabled",
        "lastName",
        "roleSlugs",
      ]);
      expect(res.items[0]?.roleSlugs).toEqual(["principal"]);
      expect(res.items[1]?.isActive).toBe(false);
    });

    it("should escape SQL LIKE wildcards when search is provided", async () => {
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([
          {
            id: "u-like",
            first_name: "100%_Match",
            last_name: "User",
            email: "match@school.edu",
            is_active: true,
            is_two_factor_enabled: false,
            created_at: new Date("2026-12-17T08:00:00.000Z"),
          },
        ])
        .mockResolvedValueOnce([{ total: BigInt(1) }]);
      mockPrisma.userRole.findMany.mockResolvedValue([]);

      const res = await service.getUsers(schoolId, { page: 1, limit: 20, search: "100%_\\test" });
      expect(res.total).toBe(1);
      expect(res.items[0]?.firstName).toBe("100%_Match");
      const firstRawCall = mockPrisma.$queryRaw.mock.calls[0]!;
      expect(firstRawCall.slice(1)).toContain("%100\\%\\_\\\\test%");
    });
  });
});
