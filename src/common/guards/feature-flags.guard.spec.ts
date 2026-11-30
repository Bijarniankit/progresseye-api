import { type ExecutionContext, ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { FeatureFlagsGuard } from "./feature-flags.guard";

describe("FeatureFlagsGuard (Phase 13b-2b)", () => {
  let guard: FeatureFlagsGuard;
  let reflector: jest.Mocked<Reflector>;
  let mockPrisma: any;
  let mockFeatureCache: any;

  const createMockContext = (user?: any): ExecutionContext =>
    ({
      getHandler: () => jest.fn(),
      getClass: () => jest.fn(),
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as jest.Mocked<Reflector>;

    mockPrisma = {
      withTenant: jest.fn(async (_schoolId: string, fn: (tx: any) => Promise<any>) =>
        fn({
          schoolFeature: {
            findMany: jest.fn().mockResolvedValue([]),
          },
        }),
      ),
    };

    mockFeatureCache = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    };

    guard = new FeatureFlagsGuard(reflector, mockPrisma, mockFeatureCache);
  });

  it("should skip feature check on @Public routes", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === "isPublic") return true;
      return "biometric_attendance";
    });

    const allowed = await guard.canActivate(createMockContext(undefined));
    expect(allowed).toBe(true);
    expect(mockFeatureCache.get).not.toHaveBeenCalled();
  });

  it("should allow when no @RequireFeature metadata is present", async () => {
    reflector.getAllAndOverride.mockReturnValue(undefined);
    const allowed = await guard.canActivate(createMockContext({ schoolId: "s-1", userId: "u-1" }));
    expect(allowed).toBe(true);
  });

  it("should throw UnauthorizedException when user context is missing on feature-gated route", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === "isPublic") return false;
      if (key === "required_feature_key") return "biometric_attendance";
      return undefined;
    });

    await expect(guard.canActivate(createMockContext(undefined))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("should throw 403 FEATURE_DISABLED when school has no row (default disabled) without leaking tenant state", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === "isPublic") return false;
      if (key === "required_feature_key") return "biometric_attendance";
      return undefined;
    });
    mockFeatureCache.get.mockResolvedValue(null);

    await expect(
      guard.canActivate(createMockContext({ schoolId: "school-1", userId: "user-1" })),
    ).rejects.toThrow(ForbiddenException);

    try {
      await guard.canActivate(createMockContext({ schoolId: "school-1", userId: "user-1" }));
    } catch (err: any) {
      expect(err.getResponse()).toEqual({
        statusCode: 403,
        code: "FEATURE_DISABLED",
        message: "FEATURE_DISABLED: This feature is not enabled for your school.",
      });
    }
  });

  it("should allow when feature is enabled in cache", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === "isPublic") return false;
      if (key === "required_feature_key") return "online_payments";
      return undefined;
    });
    mockFeatureCache.get.mockResolvedValue(["online_payments"]);

    const allowed = await guard.canActivate(
      createMockContext({ schoolId: "school-1", userId: "user-1" }),
    );
    expect(allowed).toBe(true);
    expect(mockPrisma.withTenant).not.toHaveBeenCalled();
  });

  it("should fall back to PostgreSQL on cache miss, populate cache, and allow if enabled", async () => {
    reflector.getAllAndOverride.mockImplementation((key: any) => {
      if (key === "isPublic") return false;
      if (key === "required_feature_key") return "transport_gps";
      return undefined;
    });
    mockFeatureCache.get.mockResolvedValue(null);
    mockPrisma.withTenant.mockImplementation(
      async (_schoolId: string, fn: (tx: any) => Promise<any>) =>
        fn({
          schoolFeature: {
            findMany: jest.fn().mockResolvedValue([{ featureKey: "transport_gps" }]),
          },
        }),
    );

    const allowed = await guard.canActivate(
      createMockContext({ schoolId: "school-1", userId: "user-1" }),
    );
    expect(allowed).toBe(true);
    expect(mockFeatureCache.set).toHaveBeenCalledWith("school-1", ["transport_gps"]);
  });
});
