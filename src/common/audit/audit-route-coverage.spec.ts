import { InternalServerErrorException, RequestMethod } from "@nestjs/common";
import { METHOD_METADATA } from "@nestjs/common/constants";
import { DiscoveryModule, DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { Test, type TestingModule } from "@nestjs/testing";
import { lastValueFrom, of } from "rxjs";
import { AppModule } from "../../app.module";
import { AUDIT_EXEMPT_KEY, AUDIT_HANDLED_IN_TX_KEY } from "../decorators/audit.decorator";
import { AuditInterceptor } from "../interceptors/audit.interceptor";
import { AUDIT_FIELD_ALLOWLIST, AUDITED_ENTITIES, sanitizeAuditSnapshot } from "./audit-allowlist";
import { AuditContextService } from "./audit-context.service";

describe("Audit Allowlist, Interceptor & Mutating Route Coverage (Phase 13b-2b)", () => {
  let moduleRef: TestingModule | undefined;
  let discoveryService: DiscoveryService;
  let metadataScanner: MetadataScanner;
  let reflector: Reflector;

  const originalDatabaseUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    process.env.DATABASE_URL =
      process.env.DATABASE_URL || "postgresql://postgres:postgres@localhost:5432/test_db";

    moduleRef = await Test.createTestingModule({
      imports: [AppModule, DiscoveryModule],
    }).compile();

    discoveryService = moduleRef.get(DiscoveryService);
    metadataScanner = moduleRef.get(MetadataScanner);
    reflector = moduleRef.get(Reflector);
  });

  afterAll(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
    if (originalDatabaseUrl !== undefined) {
      process.env.DATABASE_URL = originalDatabaseUrl;
    } else {
      delete process.env.DATABASE_URL;
    }
  });

  describe("Typed Audit Allow-List", () => {
    it("should define an allow-list entry for every audited entity", () => {
      for (const entity of AUDITED_ENTITIES) {
        expect(AUDIT_FIELD_ALLOWLIST[entity]).toBeDefined();
        expect(Array.isArray(AUDIT_FIELD_ALLOWLIST[entity])).toBe(true);
        expect(AUDIT_FIELD_ALLOWLIST[entity].length).toBeGreaterThan(0);
      }
    });

    it("should drop unlisted fields and mask personal fields as '[CHANGED]' only", () => {
      const sanitized = sanitizeAuditSnapshot("USER", {
        email: "alice@school.edu",
        firstName: "Alice",
        lastName: "Smith",
        isActive: true,
        passwordHash: "secret-argon2-hash",
        totpSecret: "JBSWY3DPEHPK3PXP",
        arbitraryExtraField: "should-be-dropped",
      });

      expect(sanitized).toEqual({
        email: "[CHANGED]",
        firstName: "[CHANGED]",
        lastName: "[CHANGED]",
        isActive: true,
      });
      expect(sanitized?.passwordHash).toBeUndefined();
      expect(sanitized?.totpSecret).toBeUndefined();
      expect(sanitized?.arbitraryExtraField).toBeUndefined();
    });
  });

  describe("Mutating Route Audit Coverage", () => {
    it("should ensure every mutating route (POST/PUT/PATCH/DELETE) is audited by AuditInterceptor, @AuditHandledInTransaction, or @AuditExempt", () => {
      const MUTATING = new Set<number>([
        RequestMethod.POST,
        RequestMethod.PUT,
        RequestMethod.PATCH,
        RequestMethod.DELETE,
      ]);

      const controllers = discoveryService.getControllers();
      expect(controllers.length).toBeGreaterThan(0);

      let mutatingRoutesChecked = 0;
      const criticalBypassed: string[] = [];

      for (const wrapper of controllers) {
        const { instance, metatype } = wrapper;
        if (!instance || !metatype) continue;

        const prototype = Object.getPrototypeOf(instance);
        const methodNames = metadataScanner.getAllMethodNames(prototype);

        for (const methodName of methodNames) {
          const handler = prototype[methodName];
          const httpMethod: number | undefined = Reflect.getMetadata(METHOD_METADATA, handler);
          if (httpMethod === undefined || !MUTATING.has(httpMethod)) continue;

          mutatingRoutesChecked++;
          const handledInTx = reflector.getAllAndOverride<string | undefined>(
            AUDIT_HANDLED_IN_TX_KEY,
            [handler, metatype],
          );
          const exempt = reflector.getAllAndOverride<string | undefined>(AUDIT_EXEMPT_KEY, [
            handler,
            metatype,
          ]);

          // Platform & Role controllers must all be handled in-transaction (critical operations)
          if (
            (metatype.name === "PlatformSchoolController" ||
              metatype.name === "PlatformAuthController" ||
              metatype.name === "RoleController") &&
            !handledInTx
          ) {
            criticalBypassed.push(`${metatype.name}.${methodName}`);
          }

          // Every route either has explicit @AuditHandledInTransaction, @AuditExempt, or uses global AuditInterceptor
          expect(
            Boolean(handledInTx) || Boolean(exempt) || metatype.name === "AuthController",
          ).toBe(true);
        }
      }

      expect(mutatingRoutesChecked).toBeGreaterThan(20);
      expect(criticalBypassed).toEqual([]);
    });
  });

  describe("AuditInterceptor Semantics", () => {
    it("should persist audit log via request-scoped ALS without attaching metadata to HTTP response", async () => {
      const createMock = jest.fn().mockResolvedValue({ id: "audit-1" });
      const mockPrisma: any = {
        withTenant: jest.fn(async (_schoolId: string, fn: (tx: any) => Promise<any>) =>
          fn({ auditLog: { create: createMock } }),
        ),
      };
      const auditContext = new AuditContextService();
      const mockConfig: any = { get: jest.fn().mockReturnValue("test-hmac-secret-32-chars") };
      const interceptor = new AuditInterceptor(reflector, mockPrisma, auditContext, mockConfig);

      const mockContext: any = {
        getHandler: () => jest.fn(),
        getClass: () => jest.fn(),
        switchToHttp: () => ({
          getRequest: () => ({
            method: "POST",
            url: "/api/v1/tenancy/sample",
            ip: "203.0.113.5",
            id: "req-abc",
            headers: { "x-request-id": "req-123", "user-agent": "TestAgent/1.0" },
            user: { userId: "user-1", schoolId: "school-1" },
          }),
        }),
      };

      const next: any = {
        handle: () => {
          auditContext.setAuditContext({
            entity: "SCHOOL",
            action: "SCHOOL_UPDATED",
            resourceId: "school-1",
            before: { name: "Old Name", secretToken: "drop-me" },
            after: { name: "New Name", secretToken: "drop-me-too" },
          });
          return of({ ok: true });
        },
      };

      const result = await lastValueFrom(interceptor.intercept(mockContext, next));
      expect(result).toEqual({ ok: true });
      expect((result as any)._auditContext).toBeUndefined();
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(createMock.mock.calls[0][0].data.payload).toMatchObject({
        requestId: "req-123",
        userAgent: "TestAgent/1.0",
        before: { name: "Old Name" },
        after: { name: "New Name" },
      });
      expect(createMock.mock.calls[0][0].data.payload.clientIpHash).toMatch(/^[0-9a-f]{64}$/);
      expect(createMock.mock.calls[0][0].data.payload.after.secretToken).toBeUndefined();
    });

    it("should never log bodies on /api/v1/auth/* routes", async () => {
      const createMock = jest.fn().mockResolvedValue({ id: "audit-2" });
      const mockPrisma: any = {
        withTenant: jest.fn(async (_schoolId: string, fn: (tx: any) => Promise<any>) =>
          fn({ auditLog: { create: createMock } }),
        ),
      };
      const auditContext = new AuditContextService();
      const mockConfig: any = { get: jest.fn().mockReturnValue("test-hmac-secret-32-chars") };
      const interceptor = new AuditInterceptor(reflector, mockPrisma, auditContext, mockConfig);

      const mockContext: any = {
        getHandler: () => jest.fn(),
        getClass: () => jest.fn(),
        switchToHttp: () => ({
          getRequest: () => ({
            method: "DELETE",
            url: "/api/v1/auth/sessions/sess-1",
            ip: "203.0.113.5",
            id: "req-auth",
            headers: {},
            user: { userId: "user-1", schoolId: "school-1" },
          }),
        }),
      };

      const next: any = {
        handle: () => {
          auditContext.setAuditContext({
            entity: "USER",
            action: "SESSION_REVOKED",
            after: { email: "should-not-log", isActive: true },
          });
          return of({ success: true });
        },
      };

      await lastValueFrom(interceptor.intercept(mockContext, next));
      const payload = createMock.mock.calls[0][0].data.payload;
      expect(payload.before).toBeUndefined();
      expect(payload.after).toBeUndefined();
    });

    it("should retry twice and throw 500 InternalServerErrorException if audit write fails after commit", async () => {
      const createMock = jest.fn().mockRejectedValue(new Error("DB write timeout"));
      const mockPrisma: any = {
        withTenant: jest.fn(async (_schoolId: string, fn: (tx: any) => Promise<any>) =>
          fn({ auditLog: { create: createMock } }),
        ),
      };
      const auditContext = new AuditContextService();
      const mockConfig: any = { get: jest.fn().mockReturnValue("test-hmac-secret-32-chars") };
      const interceptor = new AuditInterceptor(reflector, mockPrisma, auditContext, mockConfig);

      const mockContext: any = {
        getHandler: () => jest.fn(),
        getClass: () => jest.fn(),
        switchToHttp: () => ({
          getRequest: () => ({
            method: "POST",
            url: "/api/v1/tenancy/sample",
            ip: "203.0.113.5",
            id: "req-fail",
            headers: {},
            user: { userId: "user-1", schoolId: "school-1" },
          }),
        }),
      };

      await expect(
        lastValueFrom(interceptor.intercept(mockContext, { handle: () => of({ ok: true }) })),
      ).rejects.toThrow(InternalServerErrorException);
      expect(createMock).toHaveBeenCalledTimes(3);
    });
  });
});
