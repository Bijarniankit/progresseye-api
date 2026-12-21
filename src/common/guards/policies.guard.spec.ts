import { type ExecutionContext, ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { RoleService } from "../../modules/identity/application/role.service";
import { AbilityFactory } from "../../modules/identity/domain/ability.factory";
import { IS_AUTHENTICATED_KEY } from "../decorators/authenticated.decorator";
import { IS_PUBLIC_KEY } from "../decorators/public.decorator";
import {
  REQUIRED_ANY_PERMISSIONS_KEY,
  REQUIRED_PERMISSIONS_KEY,
} from "../decorators/require-permission.decorator";
import { PoliciesGuard } from "./policies.guard";

describe("PoliciesGuard", () => {
  let guard: PoliciesGuard;
  let reflector: jest.Mocked<Reflector>;
  let roleService: jest.Mocked<RoleService>;
  let abilityFactory: AbilityFactory;

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as jest.Mocked<Reflector>;

    roleService = {
      getEffectivePermissions: jest.fn().mockResolvedValue([]),
      isTwoFactorEnabled: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<RoleService>;

    abilityFactory = new AbilityFactory();

    guard = new PoliciesGuard(reflector, roleService, abilityFactory);
  });

  const createMockContext = (request: any): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => request,
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;

  it("should allow request immediately if route is marked @Public", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === IS_PUBLIC_KEY) return true;
      return undefined;
    });

    const context = createMockContext({});
    const allowed = await guard.canActivate(context);

    expect(allowed).toBe(true);
    expect(roleService.getEffectivePermissions).not.toHaveBeenCalled();
  });

  it("should allow request if marked @Authenticated and user context is present", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === IS_AUTHENTICATED_KEY) return true;
      return undefined;
    });

    const context = createMockContext({
      user: { userId: "user-1", schoolId: "school-1", sessionId: "sess-1" },
    });
    const allowed = await guard.canActivate(context);

    expect(allowed).toBe(true);
    expect(roleService.getEffectivePermissions).toHaveBeenCalledWith("school-1", "user-1");
  });

  it("should throw UnauthorizedException if marked @Authenticated and user context is missing", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === IS_AUTHENTICATED_KEY) return true;
      return undefined;
    });

    const context = createMockContext({});
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
  });

  it("should allow request if no permission requirements exist", async () => {
    reflector.getAllAndOverride.mockImplementation(() => undefined);

    const context = createMockContext({});
    const allowed = await guard.canActivate(context);

    expect(allowed).toBe(true);
  });

  it("should throw UnauthorizedException if user context is missing on protected route", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === REQUIRED_PERMISSIONS_KEY) {
        return [{ action: "read", resource: "identity.role", code: "identity.role.read" }];
      }
      return undefined;
    });

    const context = createMockContext({});
    await expect(guard.canActivate(context)).rejects.toThrow(UnauthorizedException);
  });

  it("should allow request when user holds required permission", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === REQUIRED_PERMISSIONS_KEY) {
        return [{ action: "read", resource: "identity.role", code: "identity.role.read" }];
      }
      return undefined;
    });

    roleService.getEffectivePermissions.mockResolvedValue(["identity.role.read"]);

    const context = createMockContext({
      user: { userId: "user-1", schoolId: "school-1", sessionId: "sess-1" },
    });

    const allowed = await guard.canActivate(context);
    expect(allowed).toBe(true);
    expect(roleService.getEffectivePermissions).toHaveBeenCalledWith("school-1", "user-1");
  });

  it("should throw ForbiddenException when user lacks required permission", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === REQUIRED_PERMISSIONS_KEY) {
        return [{ action: "delete", resource: "identity.role", code: "identity.role.delete" }];
      }
      return undefined;
    });

    roleService.getEffectivePermissions.mockResolvedValue(["identity.role.read"]);

    const context = createMockContext({
      user: { userId: "user-1", schoolId: "school-1", sessionId: "sess-1" },
    });

    await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
  });

  describe("Guard-level 2FA enforcement (Phase 13b-2)", () => {
    it("should throw 403 TWO_FACTOR_REQUIRED on non-exempt route when user has sensitive permissions and 2FA is disabled", async () => {
      reflector.getAllAndOverride.mockImplementation((key: any) => {
        if (key === IS_AUTHENTICATED_KEY) return true;
        return undefined;
      });

      roleService.getEffectivePermissions.mockResolvedValue(["identity.user.create"]);
      roleService.isTwoFactorEnabled.mockResolvedValue(false);

      const context = createMockContext({
        url: "/api/v1/identity/users/me/effective-permissions",
        user: { userId: "principal-1", schoolId: "school-1", sessionId: "sess-1" },
      });

      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    });

    it("should allow request on non-exempt route when user has sensitive permissions and 2FA is enabled", async () => {
      reflector.getAllAndOverride.mockImplementation((key: any) => {
        if (key === IS_AUTHENTICATED_KEY) return true;
        return undefined;
      });

      roleService.getEffectivePermissions.mockResolvedValue(["identity.user.create"]);
      roleService.isTwoFactorEnabled.mockResolvedValue(true);

      const context = createMockContext({
        url: "/api/v1/identity/users/me/effective-permissions",
        user: { userId: "principal-1", schoolId: "school-1", sessionId: "sess-1" },
      });

      const allowed = await guard.canActivate(context);
      expect(allowed).toBe(true);
    });

    it("should allow request on exempt routes even when user has sensitive permissions and 2FA is disabled", async () => {
      reflector.getAllAndOverride.mockImplementation((key: any) => {
        if (key === IS_AUTHENTICATED_KEY) return true;
        return undefined;
      });

      roleService.getEffectivePermissions.mockResolvedValue(["identity.user.create"]);
      roleService.isTwoFactorEnabled.mockResolvedValue(false);

      const exemptUrls = [
        "/api/v1/auth/2fa/setup",
        "/api/v1/auth/2fa/enable",
        "/api/v1/auth/sessions",
        "/api/v1/auth/sessions/sess-123",
        "/api/v1/auth/logout",
      ];

      for (const url of exemptUrls) {
        const context = createMockContext({
          url,
          user: { userId: "principal-1", schoolId: "school-1", sessionId: "sess-1" },
        });

        const allowed = await guard.canActivate(context);
        expect(allowed).toBe(true);
      }

      const nonExemptUrls = [
        "/api/v1/auth/logout-all",
        "/api/v1/auth/2fa/recovery/regenerate",
        "/api/v1/identity/users/me/effective-permissions",
      ];

      for (const url of nonExemptUrls) {
        const context = createMockContext({
          url,
          user: { userId: "principal-1", schoolId: "school-1", sessionId: "sess-1" },
        });

        await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      }
    });
  });

  describe("@RequireAnyPermission semantics", () => {
    const anyReqs = [
      { action: "read", resource: "academic.class", code: "academic.class.read" },
      { action: "manage", resource: "academic.year", code: "academic.year.manage" },
    ];

    it("allows a user holding at least one listed permission", async () => {
      reflector.getAllAndOverride.mockImplementation((key: unknown) => {
        if (key === REQUIRED_ANY_PERMISSIONS_KEY) return anyReqs;
        return undefined;
      });
      roleService.getEffectivePermissions.mockResolvedValue(["academic.year.manage"]);

      const ctx = createMockContext({
        user: { userId: "mgr-1", schoolId: "school-1", sessionId: "sess-1" },
      });
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    });

    it("denies with 403 FORBIDDEN_INSUFFICIENT_PERMISSIONS when user holds neither permission", async () => {
      reflector.getAllAndOverride.mockImplementation((key: unknown) => {
        if (key === REQUIRED_ANY_PERMISSIONS_KEY) return anyReqs;
        return undefined;
      });
      roleService.getEffectivePermissions.mockResolvedValue(["documents.record.read"]);

      const ctx = createMockContext({
        user: { userId: "lib-1", schoolId: "school-1", sessionId: "sess-1" },
      });
      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        response: { code: "FORBIDDEN_INSUFFICIENT_PERMISSIONS" },
      });
    });

    it("still enforces 2FA (403 TWO_FACTOR_REQUIRED) on @RequireAnyPermission routes", async () => {
      reflector.getAllAndOverride.mockImplementation((key: unknown) => {
        if (key === REQUIRED_ANY_PERMISSIONS_KEY) return anyReqs;
        return undefined;
      });
      roleService.getEffectivePermissions.mockResolvedValue([
        "identity.user.read",
        "academic.year.manage",
      ]);
      roleService.isTwoFactorEnabled.mockResolvedValue(false);

      const ctx = createMockContext({
        url: "/api/v1/academic/years",
        user: { userId: "principal-1", schoolId: "school-1", sessionId: "sess-1" },
      });
      await expect(guard.canActivate(ctx)).rejects.toMatchObject({
        response: { code: "TWO_FACTOR_REQUIRED" },
      });
    });
  });
});
