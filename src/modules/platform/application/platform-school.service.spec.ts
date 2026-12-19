import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { TenantContextService } from "../../../common/request-context/tenant-context.service";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { RoleService } from "../../identity/application/role.service";
import { TokenService } from "../../identity/domain/token.service";
import { AuthEmailNotificationService } from "../../identity/infra/auth-email-notification.service";
import {
  FEATURE_CATALOG,
  isSafePublicHttpsWebhookUrl,
  toggleFeatureSchema,
} from "../domain/feature-catalog";
import { PlatformAuditService } from "./platform-audit.service";
import { PlatformSchoolService } from "./platform-school.service";

describe("PlatformSchoolService", () => {
  let service: PlatformSchoolService;
  let mockPrisma: any;
  let mockRoleService: any;
  let mockPlatformAudit: any;
  let mockConfig: any;
  let mockTokenService: any;
  let mockEmailNotification: any;

  beforeEach(async () => {
    mockPrisma = {
      $transaction: jest.fn(async (callback: any) => callback(mockPrisma)),
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(),
      school: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      subscriptionPlan: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      schoolFeature: {
        upsert: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      role: {
        findFirst: jest.fn(),
      },
      user: {
        findFirst: jest.fn(),
      },
      schoolInvite: {
        create: jest.fn(),
      },
      withPlatformTenant: jest.fn(async (_targetSchoolId: string, op: any) => op(mockPrisma)),
    };
    mockRoleService = {
      seedBuiltInRolesForSchool: jest.fn().mockResolvedValue(undefined),
    };
    mockPlatformAudit = {
      recordEvent: jest.fn().mockResolvedValue(undefined),
    };
    mockConfig = {
      get: jest.fn().mockReturnValue("test-hmac-secret-32-chars-long"),
    };
    mockTokenService = {
      generateLifecycleToken: jest.fn().mockReturnValue("test-random-opaque-token"),
      hashToken: jest.fn().mockReturnValue("test-sha256-hash"),
      buildCompoundLifecycleToken: jest
        .fn()
        .mockReturnValue("018f0000-0000-7000-8000-000000000001.test-random-opaque-token"),
    };
    mockEmailNotification = {
      sendInviteEmail: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformSchoolService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: RoleService, useValue: mockRoleService },
        { provide: PlatformAuditService, useValue: mockPlatformAudit },
        { provide: AppConfigService, useValue: mockConfig },
        {
          provide: TenantContextService,
          useValue: { run: jest.fn((_, fn) => fn()), validateTenantId: jest.fn() },
        },
        { provide: TokenService, useValue: mockTokenService },
        { provide: AuthEmailNotificationService, useValue: mockEmailNotification },
      ],
    }).compile();

    service = module.get<PlatformSchoolService>(PlatformSchoolService);
  });

  describe("provisionSchool()", () => {
    it("should provision a school via platform_provision_school and seed roles", async () => {
      const generatedSchoolId = "new-school-uuid";
      mockPrisma.$queryRaw.mockResolvedValue([{ school_id: generatedSchoolId }]);

      const res = await service.provisionSchool(
        { name: "Greenwood Academy", slug: "greenwood-academy" },
        "platform-admin-uuid",
        { ip: "127.0.0.1" },
      );

      expect(res.id).toBe(generatedSchoolId);
      expect(res.name).toBe("Greenwood Academy");
      expect(res.slug).toBe("greenwood-academy");
      expect(mockRoleService.seedBuiltInRolesForSchool).toHaveBeenCalledWith(
        generatedSchoolId,
        "platform-admin-uuid",
      );
      expect(mockPlatformAudit.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "PLATFORM_SCHOOL_PROVISION_COMPLETE" }),
      );
    });

    it("should map SLUG_ALREADY_EXISTS to ConflictException", async () => {
      mockPrisma.$queryRaw.mockRejectedValue(
        new Error("SLUG_ALREADY_EXISTS: school with slug already exists"),
      );

      await expect(
        service.provisionSchool(
          { name: "Duplicate", slug: "duplicate-slug" },
          "platform-admin-uuid",
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(ConflictException);
    });

    it("should map RESERVED_SLUG to BadRequestException", async () => {
      mockPrisma.$queryRaw.mockRejectedValue(
        new Error("RESERVED_SLUG: system is a reserved system slug"),
      );

      await expect(
        service.provisionSchool({ name: "System Admin", slug: "system" }, "platform-admin-uuid", {
          ip: "127.0.0.1",
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe("reseedRoles()", () => {
    it("should reject reseed if school does not exist", async () => {
      mockPrisma.school.findUnique.mockResolvedValue(null);

      await expect(
        service.reseedRoles("nonexistent-id", "platform-admin-uuid", { ip: "127.0.0.1" }),
      ).rejects.toThrow(NotFoundException);
    });

    it("should reseed roles for existing school and write audit row", async () => {
      mockPrisma.school.findUnique.mockResolvedValue({
        id: "school-uuid",
        slug: "existing-school",
      });

      const res = await service.reseedRoles("school-uuid", "platform-admin-uuid", {
        ip: "127.0.0.1",
      });

      expect(res.success).toBe(true);
      expect(res.reseededRoles).toBe(12);
      expect(mockRoleService.seedBuiltInRolesForSchool).toHaveBeenCalledWith(
        "school-uuid",
        "platform-admin-uuid",
      );
      expect(mockPlatformAudit.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "PLATFORM_SCHOOL_RESEED_ROLES" }),
      );
    });
  });

  describe("createPrincipalInvite()", () => {
    const schoolId = "018f0000-0000-7000-8000-000000000001";
    const actorUserId = "018f0000-0000-7000-8000-000000000002";

    it("should throw NotFoundException if school does not exist", async () => {
      mockPrisma.school.findFirst.mockResolvedValue(null);

      await expect(
        service.createPrincipalInvite(
          schoolId,
          actorUserId,
          { email: "principal@example.com", firstName: "Alice", lastName: "Smith" },
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it("should throw BadRequestException if principal role not seeded", async () => {
      mockPrisma.school.findFirst.mockResolvedValue({ id: schoolId, name: "Greenwood Academy" });
      mockPrisma.role.findFirst.mockResolvedValue(null);

      await expect(
        service.createPrincipalInvite(
          schoolId,
          actorUserId,
          { email: "principal@example.com", firstName: "Alice", lastName: "Smith" },
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it("should return generic message if user already exists in school", async () => {
      mockPrisma.school.findFirst.mockResolvedValue({ id: schoolId, name: "Greenwood Academy" });
      mockPrisma.role.findFirst.mockResolvedValue({ id: "role-principal", name: "Principal" });
      mockPrisma.user.findFirst.mockResolvedValue({ id: "existing-user" });

      const existingRes = await service.createPrincipalInvite(
        schoolId,
        actorUserId,
        { email: "existing@example.com", firstName: "Alice", lastName: "Smith" },
        { ip: "127.0.0.1" },
      );

      expect(existingRes.message).toBe("If eligible, an invitation has been dispatched.");
      expect(mockPrisma.schoolInvite.create).not.toHaveBeenCalled();

      // Compare exact key sets and message against new-invite branch
      mockPrisma.user.findFirst.mockResolvedValueOnce(null);
      mockPrisma.schoolInvite.create.mockResolvedValueOnce({ id: "invite-eq" });
      const newRes = await service.createPrincipalInvite(
        schoolId,
        actorUserId,
        { email: "newprincipal@example.com", firstName: "Bob", lastName: "Jones" },
        { ip: "127.0.0.1" },
      );
      expect(Object.keys(newRes).sort()).toEqual(Object.keys(existingRes).sort());
      expect(Object.keys(newRes).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(newRes.message).toBe(existingRes.message);
    });

    it("should create school invite and send email for valid invitation", async () => {
      mockPrisma.school.findFirst.mockResolvedValue({ id: schoolId, name: "Greenwood Academy" });
      mockPrisma.role.findFirst.mockResolvedValue({ id: "role-principal", name: "Principal" });
      mockPrisma.user.findFirst.mockResolvedValue(null);
      mockPrisma.schoolInvite.create.mockResolvedValue({ id: "invite-123" });

      const res = await service.createPrincipalInvite(
        schoolId,
        actorUserId,
        { email: "principal@example.com", firstName: "Alice", lastName: "Smith" },
        { ip: "127.0.0.1" },
      );

      expect(res.message).toBe("If eligible, an invitation has been dispatched.");
      expect(Object.keys(res).sort()).toEqual(["email", "expiresAt", "message"]);
      expect(mockPrisma.schoolInvite.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            schoolId,
            email: "principal@example.com",
            roleId: "role-principal",
            tokenHash: "test-sha256-hash",
          }),
        }),
      );
      expect(mockEmailNotification.sendInviteEmail).toHaveBeenCalledWith(
        "principal@example.com",
        `${schoolId}.test-random-opaque-token`,
        "Greenwood Academy",
        "Principal",
      );
      expect(mockPlatformAudit.recordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "PLATFORM_SCHOOL_INVITE_CREATE",
          payload: expect.objectContaining({
            email: "[CHANGED]",
            firstName: "[CHANGED]",
            lastName: "[CHANGED]",
          }),
        }),
      );
    });
  });

  describe("provisionSchool plan/feature seeding failure", () => {
    it("should fail and not emit PLATFORM_SCHOOL_PROVISION_COMPLETE if plan/feature seeding fails after school provisioning", async () => {
      const actorUserId = "platform-admin-uuid";
      mockPrisma.$queryRaw.mockResolvedValue([{ school_id: "new-school-id" }]);
      mockPrisma.subscriptionPlan.findFirst.mockResolvedValue({
        id: "plan-growth-id",
        slug: "growth",
        defaultFeatures: ["online_payments", "transport_gps"],
      });
      mockPrisma.schoolFeature.upsert.mockRejectedValueOnce(new Error("DB_SEED_FEATURE_FAILED"));

      await expect(
        service.provisionSchool(
          { name: "Failure Test Academy", slug: "failure-test", planSlug: "growth" },
          actorUserId,
          { ip: "127.0.0.1" },
        ),
      ).rejects.toThrow("DB_SEED_FEATURE_FAILED");

      expect(mockRoleService.seedBuiltInRolesForSchool).toHaveBeenCalledWith(
        "new-school-id",
        actorUserId,
      );
      expect(mockPlatformAudit.recordEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "PLATFORM_SCHOOL_PROVISION_COMPLETE" }),
      );
    });
  });

  describe("listSchools()", () => {
    it("should exclude SYSTEM_TENANT_ID, handle null plans, order deterministically, and paginate", async () => {
      const createdAt = new Date("2026-11-30T00:00:00.000Z");
      mockPrisma.school.findMany = jest.fn().mockResolvedValue([
        {
          id: "school-1",
          name: "Alpha Academy",
          slug: "alpha-academy",
          isActive: true,
          createdAt,
          subscriptionPlan: { slug: "growth", name: "Growth Plan" },
        },
        {
          id: "school-2",
          name: "Beta High",
          slug: "beta-high",
          isActive: true,
          createdAt,
          subscriptionPlan: null,
        },
      ]);
      mockPrisma.school.count = jest.fn().mockResolvedValue(5);
      mockPrisma.schoolFeature.findMany = jest
        .fn()
        .mockResolvedValueOnce([
          { featureKey: "online_payments", isEnabled: true },
          { featureKey: "hostel_management", isEnabled: false },
        ])
        .mockResolvedValueOnce([]);

      const res = await service.listSchools(
        { page: 2, limit: 2 },
        "018f0000-0000-7000-8000-000000000002",
        { ip: "127.0.0.1" },
      );

      expect(res).toEqual({
        items: [
          {
            id: "school-1",
            name: "Alpha Academy",
            slug: "alpha-academy",
            plan: { slug: "growth", name: "Growth Plan" },
            isActive: true,
            createdAt,
            features: [
              { featureKey: "biometric_attendance", isEnabled: false },
              { featureKey: "online_payments", isEnabled: true },
              { featureKey: "transport_gps", isEnabled: false },
              { featureKey: "hostel_management", isEnabled: false },
              { featureKey: "counseling_notes", isEnabled: false },
            ],
          },
          {
            id: "school-2",
            name: "Beta High",
            slug: "beta-high",
            plan: null,
            isActive: true,
            createdAt,
            features: FEATURE_CATALOG.map((featureKey) => ({ featureKey, isEnabled: false })),
          },
        ],
        total: 5,
        page: 2,
        limit: 2,
      });
      expect(mockPrisma.withPlatformTenant).toHaveBeenCalledTimes(2);
      expect(mockPrisma.withPlatformTenant).toHaveBeenCalledWith(
        "school-1",
        expect.any(Function),
        expect.objectContaining({
          operationName: "PLATFORM_SCHOOL_FEATURES_READ",
          skipAudit: true,
        }),
      );
      expect(mockPrisma.school.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          skip: 2,
          take: 2,
        }),
      );
    });
  });

  describe("webhookUrl SSRF & scheme validation", () => {
    it("accepts public https webhook URLs and rejects http, loopback, private, link-local, internal, and oversized URLs", () => {
      expect(isSafePublicHttpsWebhookUrl("https://hooks.example.org/events")).toBe(true);
      expect(
        toggleFeatureSchema.safeParse({
          isEnabled: true,
          config: { webhookUrl: "https://hooks.example.org/events" },
        }).success,
      ).toBe(true);

      const unsafeUrls = [
        "http://hooks.example.org/events",
        "https://localhost/webhook",
        "https://127.0.0.1/webhook",
        "https://10.0.0.1/webhook",
        "https://172.16.0.1/webhook",
        "https://192.168.1.10/webhook",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/webhook",
        "https://[::ffff:7f00:1]/webhook",
        "https://[::ffff:a00:1]/webhook",
        "https://[::ffff:127.0.0.1]/webhook",
        "https://[0:0:0:0:0:ffff:7f00:1]/webhook",
        "https://2130706433/webhook",
        "https://0177.0.0.1/webhook",
        "https://0x7f.0.0.1/webhook",
        "https://127.1/webhook",
        "https://[fd00::1]/webhook",
        "https://worker.internal/hook",
        "https://service.local/hook",
        "https://intranet/hook",
        "https://user:pass@hooks.example.org/hook",
        `https://hooks.example.org/${"a".repeat(240)}`,
      ];

      for (const badUrl of unsafeUrls) {
        expect(
          toggleFeatureSchema.safeParse({
            isEnabled: true,
            config: { webhookUrl: badUrl },
          }).success,
        ).toBe(false);
      }
    });
  });
});
