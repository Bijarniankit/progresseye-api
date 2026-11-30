import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  InternalServerErrorException,
  Logger,
  type NestInterceptor,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Prisma } from "@prisma/client";
import type { FastifyRequest } from "fastify";
import { from, Observable, switchMap } from "rxjs";
import { AppConfigService } from "../../config/config.service";
import { PrismaService } from "../../infra/prisma/prisma.service";
import { type AuditedEntity, sanitizeAuditSnapshot } from "../audit/audit-allowlist";
import { AuditContextService } from "../audit/audit-context.service";
import { AUDIT_EXEMPT_KEY, AUDIT_HANDLED_IN_TX_KEY } from "../decorators/audit.decorator";
import { hmacHash } from "../utils/sanitization";

interface RequestWithUser extends FastifyRequest {
  user?: {
    userId: string;
    schoolId: string;
    sessionId?: string;
  };
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);
  private readonly MAX_RETRIES = 2;
  private readonly RETRY_DELAY_MS = 50;

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly auditContext: AuditContextService,
    private readonly config: AppConfigService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const method = (request.method || "GET").toUpperCase();

    if (!MUTATING_METHODS.has(method)) {
      return next.handle();
    }

    const handledInTx = this.reflector.getAllAndOverride<string | undefined>(
      AUDIT_HANDLED_IN_TX_KEY,
      [context.getHandler(), context.getClass()],
    );
    const exempt = this.reflector.getAllAndOverride<string | undefined>(AUDIT_EXEMPT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (handledInTx || exempt) {
      return next.handle();
    }

    return new Observable((subscriber) =>
      this.auditContext.run(() =>
        next
          .handle()
          .pipe(
            switchMap((responseData) =>
              from(this.persistAuditEntry(request).then(() => responseData)),
            ),
          )
          .subscribe(subscriber),
      ),
    );
  }

  private async persistAuditEntry(request: RequestWithUser): Promise<void> {
    const schoolId = request.user?.schoolId;
    if (!schoolId) {
      return;
    }

    const url = (request.url || "").split("?")[0] || "";
    const isAuthRoute = url.startsWith("/api/v1/auth/") || url.startsWith("/api/v1/platform/auth/");

    const ctxData = this.auditContext.getAuditContext();
    const entity: AuditedEntity = ctxData?.entity ?? "GENERIC";
    const action = ctxData?.action ?? `${request.method.toUpperCase()} ${url}`;

    const before = isAuthRoute
      ? undefined
      : sanitizeAuditSnapshot(entity, ctxData?.before, ctxData?.after);
    const after = isAuthRoute
      ? undefined
      : sanitizeAuditSnapshot(entity, ctxData?.after, ctxData?.before);

    const requestId =
      (request.headers["x-request-id"] as string | undefined) ?? request.id ?? "unknown";
    const hmacSecret = this.config.get("AUTH_LOG_HMAC_SECRET");
    const clientIpHash = hmacHash(request.ip || "127.0.0.1", hmacSecret);
    const userAgent = (request.headers["user-agent"] as string | undefined) ?? "unknown";

    const payload: Prisma.InputJsonValue = {
      requestId,
      clientIpHash,
      userAgent,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
    } as Prisma.InputJsonValue;

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.MAX_RETRIES; attempt++) {
      try {
        await this.prisma.withTenant(schoolId, async (tx) => {
          await tx.auditLog.create({
            data: {
              schoolId,
              userId: request.user?.userId ?? null,
              action,
              resource: entity,
              resourceId: ctxData?.resourceId ?? null,
              payload,
            },
          });
        });
        return;
      } catch (err) {
        lastError = err;
        if (attempt < this.MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, this.RETRY_DELAY_MS));
        }
      }
    }

    this.logger.error(
      `AuditInterceptor write failed after ${this.MAX_RETRIES + 1} attempts for ${action} [${requestId}]: ${(lastError as Error)?.message ?? String(lastError)}`,
    );
    throw new InternalServerErrorException("Audit persistence failed after mutation.");
  }
}
