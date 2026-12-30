import {
  isPlatformPermission,
  PERMISSIONS_CATALOG,
  requiresTwoFactor,
  SENSITIVE_PERMISSIONS,
  SYSTEM_PLATFORM_ROLES,
  TENANT_BUILT_IN_ROLES,
} from "./permissions.catalog";

describe("Permissions Catalog (Phase 13b-2)", () => {
  it("should have exactly 50 total permissions in catalog (5 platform, 45 tenant)", () => {
    expect(PERMISSIONS_CATALOG).toHaveLength(50);

    const platformPerms = PERMISSIONS_CATALOG.filter((p) => isPlatformPermission(p.code));
    const tenantPerms = PERMISSIONS_CATALOG.filter((p) => !isPlatformPermission(p.code));

    expect(platformPerms).toHaveLength(5);
    expect(tenantPerms).toHaveLength(45);

    const expectedPlatformCodes = [
      "platform.school.create",
      "platform.school.read",
      "platform.school.update",
      "platform.plan.manage",
      "platform.invite.create",
    ];
    expect(platformPerms.map((p) => p.code).sort()).toEqual(expectedPlatformCodes.sort());
    expect(tenantPerms.some((p) => p.code === "finance.payment.pay")).toBe(true);
  });

  it("should verify every code in SENSITIVE_PERMISSIONS exists in PERMISSIONS_CATALOG and fail on unknown codes", () => {
    const allCatalogCodes = new Set(PERMISSIONS_CATALOG.map((p) => p.code));
    expect(SENSITIVE_PERMISSIONS.length).toBe(21);
    expect(requiresTwoFactor(["identity.user.read"])).toBe(true);
    expect(requiresTwoFactor(["assessment.grade.unlock"])).toBe(true);
    for (const code of SENSITIVE_PERMISSIONS) {
      expect(allCatalogCodes.has(code)).toBe(true);
    }

    // Verify assertion fails on unknown code
    const unknownCode = "nonexistent.permission.code";
    expect(allCatalogCodes.has(unknownCode as any)).toBe(false);
  });

  it("should verify requiresTwoFactor covers platform_admin, principal, and accountant", () => {
    const platformAdmin = SYSTEM_PLATFORM_ROLES.find((r) => r.slug === "platform_admin");
    const principal = TENANT_BUILT_IN_ROLES.find((r) => r.slug === "principal");
    const accountant = TENANT_BUILT_IN_ROLES.find((r) => r.slug === "accountant");

    expect(platformAdmin).toBeDefined();
    expect(principal).toBeDefined();
    expect(accountant).toBeDefined();

    expect(requiresTwoFactor(platformAdmin!.permissions)).toBe(true);
    expect(requiresTwoFactor(principal!.permissions)).toBe(true);
    expect(requiresTwoFactor(accountant!.permissions)).toBe(true);
  });

  it("should verify non-administrative tenant roles do NOT require 2FA", () => {
    const nonSensitiveSlugs = [
      "teacher",
      "student",
      "parent",
      "librarian",
      "receptionist",
      "exam_coordinator",
      "transport_manager",
      "hostel_warden",
      "nurse",
      "counselor",
    ];

    for (const slug of nonSensitiveSlugs) {
      const role = TENANT_BUILT_IN_ROLES.find((r) => r.slug === slug);
      expect(role).toBeDefined();
      expect(requiresTwoFactor(role!.permissions)).toBe(false);
    }
  });

  it("should have exactly 1 system platform role (platform_admin) and 12 tenant built-in roles", () => {
    expect(SYSTEM_PLATFORM_ROLES).toHaveLength(1);
    expect(SYSTEM_PLATFORM_ROLES[0]?.slug).toBe("platform_admin");

    expect(TENANT_BUILT_IN_ROLES).toHaveLength(12);
  });

  it("should enforce that ZERO tenant roles hold any platform.* permissions", () => {
    for (const role of TENANT_BUILT_IN_ROLES) {
      const platformPermsInRole = role.permissions.filter((code) => isPlatformPermission(code));
      expect(platformPermsInRole).toHaveLength(0);
    }
  });

  it("should verify principal role holds exactly 44 non-platform tenant permissions (all tenant perms except parent self-service finance.payment.pay)", () => {
    const principalRole = TENANT_BUILT_IN_ROLES.find((r) => r.slug === "principal");
    expect(principalRole).toBeDefined();
    expect(principalRole?.permissions).toHaveLength(44);

    const tenantPermCodes = PERMISSIONS_CATALOG.filter(
      (p) => !isPlatformPermission(p.code) && p.code !== "finance.payment.pay",
    ).map((p) => p.code);
    expect(principalRole?.permissions.sort()).toEqual(tenantPermCodes.sort());
  });

  it("should verify parent role holds exactly 8 permissions with finance.payment.pay and without finance.payment.record", () => {
    const parent = TENANT_BUILT_IN_ROLES.find((r) => r.slug === "parent");
    expect(parent).toBeDefined();
    expect(parent?.permissions).toHaveLength(8);
    expect(parent?.permissions).toContain("finance.payment.pay");
    expect(parent?.permissions).not.toContain("finance.payment.record");
  });

  it("should verify trimmed roles do NOT hold people.student.read under ADR-011 data protection", () => {
    const trimmedRoles = [
      { slug: "librarian", expectedCount: 4 },
      { slug: "transport_manager", expectedCount: 4 },
      { slug: "hostel_warden", expectedCount: 5 },
      { slug: "nurse", expectedCount: 2 },
      { slug: "counselor", expectedCount: 2 },
    ];

    for (const { slug, expectedCount } of trimmedRoles) {
      const role = TENANT_BUILT_IN_ROLES.find((r) => r.slug === slug);
      expect(role).toBeDefined();
      expect(role?.permissions).toHaveLength(expectedCount);
      expect(role?.permissions).not.toContain("people.student.read");
    }
  });

  it("should verify hostel_warden role holds exactly 5 permissions", () => {
    const warden = TENANT_BUILT_IN_ROLES.find((r) => r.slug === "hostel_warden");
    expect(warden).toBeDefined();
    expect(warden?.permissions).toHaveLength(5);
    expect(warden?.permissions.sort()).toEqual(
      [
        "operations.hostel.read",
        "operations.hostel.write",
        "attendance.record.read",
        "attendance.record.write",
        "communication.notice.read",
      ].sort(),
    );
  });

  it("should verify platform_admin holds only platform.* permissions", () => {
    const platformAdmin = SYSTEM_PLATFORM_ROLES[0];
    expect(platformAdmin).toBeDefined();
    expect(platformAdmin?.permissions.every((p) => isPlatformPermission(p))).toBe(true);
  });
});
