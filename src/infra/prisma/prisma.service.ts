import { Injectable, type OnModuleDestroy, type OnModuleInit, Optional } from "@nestjs/common";
import { type Prisma, PrismaClient } from "@prisma/client";
import { TenantContextService } from "../../common/request-context/tenant-context.service";

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private _tenantClient: any;

  constructor(
    @Optional() private readonly tenantContext?: TenantContextService,
    @Optional() options?: ConstructorParameters<typeof PrismaClient>[0],
  ) {
    super(options);
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.$connect();
    } catch {
      // In development or when database is offline, allow app initialization
      // so health/live and offline tooling remain accessible
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  async ping(): Promise<boolean> {
    try {
      await this.$queryRawUnsafe("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Helper to set tenant context in raw SQL safely via parameterized query
   */
  async setTenantContext(schoolId: string): Promise<void> {
    if (this.tenantContext) {
      this.tenantContext.validateTenantId(schoolId);
    }
    await this.$executeRaw`SELECT set_config('app.current_school_id', ${schoolId}, true)`;
  }

  /**
   * Executes a callback within a single tenant-scoped transaction.
   * Runs `SELECT set_config('app.current_school_id', $1, true)` once on the
   * transaction connection and passes `tx` to the caller. If the callback
   * throws, the transaction rolls back cleanly.
   */
  async withTenant<T>(
    schoolId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (this.tenantContext) {
      this.tenantContext.validateTenantId(schoolId);
      const activeTenantId = this.tenantContext.getTenantId();
      if (activeTenantId && activeTenantId !== schoolId) {
        throw new Error(
          `Cross-tenant execution forbidden: active request tenant ${activeTenantId} does not match target tenant ${schoolId}. Platform operations must use withPlatformTenant.`,
        );
      }
    }
    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_school_id', ${schoolId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Cross-tenant execution wrapper exclusively for platform operations.
   * Enforces that the execution holds active platform scope,
   * sets the target tenant context internally within a transaction,
   * executes the operation, and writes an audit log entry in the same transaction.
   * If the audit log insertion fails, the entire transaction rolls back.
   * Closes BACKLOG item 8 as the sole authorized cross-tenant transaction manager.
   */
  async withPlatformTenant<T>(
    targetSchoolId: string,
    op: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { operationName?: string; clientIpHash?: string; skipAudit?: boolean },
  ): Promise<T> {
    if (!this.tenantContext || !this.tenantContext.isPlatformScope()) {
      throw new Error("Cross-tenant execution requires active platform administrative scope.");
    }
    this.tenantContext.validateTenantId(targetSchoolId);

    const store = this.tenantContext.getContext();
    if (!store?.userId) {
      throw new Error("Cross-tenant execution requires verified platform actor user ID.");
    }
    const actorUserId = store.userId;
    const opName = options?.operationName || "PLATFORM_CROSS_TENANT_OPERATION";
    const clientIpHash = options?.clientIpHash || (store as any)?.clientIpHash;
    if (
      !clientIpHash ||
      typeof clientIpHash !== "string" ||
      !/^[0-9a-f]{64}$/i.test(clientIpHash)
    ) {
      throw new Error("Cross-tenant execution requires valid 64-character HMAC clientIpHash.");
    }

    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_school_id', ${targetSchoolId}, true)`;
      const result = await op(tx);

      if (options?.skipAudit) {
        return result;
      }

      // Write platform audit log entry (platform_audit_logs is append-only, progresseye_app has INSERT only)
      // Must be in same transaction: if audit insertion fails, op(tx) rolls back
      await tx.$executeRaw`
        INSERT INTO "platform_audit_logs" (
          "id",
          "actor_user_id",
          "action",
          "resource",
          "resource_id",
          "payload",
          "client_ip_hash",
          "user_agent",
          "created_at"
        ) VALUES (
          gen_random_uuid(),
          ${actorUserId}::uuid,
          ${opName},
          'school',
          ${targetSchoolId},
          ${JSON.stringify({ operation: opName, targetSchoolId, actorUserId })}::jsonb,
          ${clientIpHash},
          COALESCE(NULLIF(current_setting('app.user_agent', true), ''), 'withPlatformTenant'),
          CURRENT_TIMESTAMP(3)
        )
      `;
      return result;
    });
  }

  /**
   * Returns a Prisma Client instance extended to enforce tenant scoping on individual operations.
   * If an active schoolId exists in TenantContextService, routes operations through withTenant.
   * Forbids nested $transaction on the extended client to prevent accidental nested connection leakage.
   */
  get client(): this {
    if (!this.tenantContext) {
      return this;
    }
    if (!this._tenantClient) {
      const tc = this.tenantContext;
      const basePrisma = this;

      this._tenantClient = this.$extends({
        client: {
          async $transaction() {
            throw new Error(
              "Nested $transaction is not permitted on tenant-scoped client. Use prisma.withTenant(schoolId, fn) for transactional workflows.",
            );
          },
        },
        query: {
          $allModels: {
            async $allOperations({ model, operation, args, query }) {
              const schoolId = tc.getTenantId();
              if (!schoolId) {
                return query(args);
              }
              return basePrisma.withTenant(schoolId, async (tx) => {
                const modelKey = (model.charAt(0).toLowerCase() +
                  model.slice(1)) as keyof Prisma.TransactionClient;
                const delegate = tx[modelKey] as
                  | Record<string, ((a: unknown) => Promise<unknown>) | undefined>
                  | undefined;
                const op = delegate?.[operation];
                if (typeof op === "function") {
                  return op(args);
                }
                return query(args);
              });
            },
          },
          async $queryRaw({ args, query }) {
            const schoolId = tc.getTenantId();
            if (!schoolId) {
              return query(args);
            }
            return basePrisma.withTenant(schoolId, async (tx) => {
              return (tx as unknown as { $queryRaw: (a: unknown) => Promise<unknown> }).$queryRaw(
                args,
              );
            });
          },
          async $executeRaw({ args, query }) {
            const schoolId = tc.getTenantId();
            if (!schoolId) {
              return query(args);
            }
            return basePrisma.withTenant(schoolId, async (tx) => {
              return (
                tx as unknown as { $executeRaw: (a: unknown) => Promise<unknown> }
              ).$executeRaw(args);
            });
          },
        },
      });
    }
    return this._tenantClient;
  }
}
