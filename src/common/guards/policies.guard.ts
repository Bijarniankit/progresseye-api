import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import { RoleService } from "../../modules/identity/application/role.service";
import { AbilityFactory } from "../../modules/identity/domain/ability.factory";
import { requiresTwoFactor } from "../../modules/identity/domain/permissions.catalog";
import { IS_AUTHENTICATED_KEY } from "../decorators/authenticated.decorator";
import { IS_PUBLIC_KEY } from "../decorators/public.decorator";
import {
  type PermissionRequirement,
  REQUIRED_ANY_PERMISSIONS_KEY,
  REQUIRED_PERMISSIONS_KEY,
} from "../decorators/require-permission.decorator";

interface RequestWithUser extends FastifyRequest {
  user?: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@Injectable()
export class PoliciesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly roleService: RoleService,
    private readonly abilityFactory: AbilityFactory,
  ) {}

  private isTwoFactorExempt(url?: string): boolean {
    if (!url) return false;
    const path = url.split("?")[0] || "";
    if (
      path === "/api/v1/auth/2fa/setup" ||
      path === "/api/v1/auth/2fa/enable" ||
      path === "/api/v1/auth/logout" ||
      path === "/api/v1/auth/sessions" ||
      /^\/api\/v1\/auth\/sessions\/[^/]+$/.test(path)
    ) {
      return true;
    }
    return false;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 1. Check if explicitly marked Public
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const isAuthenticated = this.reflector.getAllAndOverride<boolean>(IS_AUTHENTICATED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const requirements = this.reflector.getAllAndOverride<PermissionRequirement[]>(
      REQUIRED_PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );

    const anyRequirements = this.reflector.getAllAndOverride<PermissionRequirement[]>(
      REQUIRED_ANY_PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );

    // If neither authenticated nor has required permissions on a non-public route
    if (
      !isAuthenticated &&
      (!requirements || requirements.length === 0) &&
      (!anyRequirements || anyRequirements.length === 0)
    ) {
      return true;
    }

    const request = context.switchToHttp().getRequest<RequestWithUser>();
    if (!request.user?.userId || !request.user?.schoolId) {
      throw new UnauthorizedException("Authentication required to access this resource");
    }

    // 2. Guard-level 2FA enforcement (runs before @Authenticated early return)
    const isExempt = this.isTwoFactorExempt(request.url);
    let effectivePermissions: string[] | null = null;

    if (!isExempt) {
      effectivePermissions = await this.roleService.getEffectivePermissions(
        request.user.schoolId,
        request.user.userId,
      );

      if (requiresTwoFactor(effectivePermissions)) {
        const is2FaEnabled = await this.roleService.isTwoFactorEnabled(
          request.user.schoolId,
          request.user.userId,
        );
        if (!is2FaEnabled) {
          throw new ForbiddenException({
            statusCode: 403,
            code: "TWO_FACTOR_REQUIRED",
            message:
              "TWO_FACTOR_REQUIRED: Two-factor authentication enrollment is mandatory for your role privileges.",
          });
        }
      }
    }

    // 3. Check if explicitly marked Authenticated (requires valid session, exempt from RBAC)
    if (isAuthenticated) {
      return true;
    }

    // If no permission requirements declared on a non-public route
    if (
      (!requirements || requirements.length === 0) &&
      (!anyRequirements || anyRequirements.length === 0)
    ) {
      return true;
    }

    // 5. Load effective permissions for the tenant context if not already loaded
    const permissions =
      effectivePermissions ||
      (await this.roleService.getEffectivePermissions(request.user.schoolId, request.user.userId));

    // 6. Construct CASL ability engine
    const ability = this.abilityFactory.createForUser({
      userId: request.user.userId,
      schoolId: request.user.schoolId,
      permissions,
    });

    // 7. Evaluate all declared requirements (AND)
    for (const req of requirements ?? []) {
      const hasDirectCode = ability.can(req.code, "all");
      const hasActionResource = ability.can(req.action, req.resource);

      if (!hasDirectCode && !hasActionResource) {
        throw new ForbiddenException({
          statusCode: 403,
          code: "FORBIDDEN_INSUFFICIENT_PERMISSIONS",
          message: `Access denied: missing required permission '${req.code}'`,
        });
      }
    }

    // 8. Evaluate any-of declared requirements (OR)
    if (anyRequirements && anyRequirements.length > 0) {
      const satisfied = anyRequirements.some(
        (req) => ability.can(req.code, "all") || ability.can(req.action, req.resource),
      );
      if (!satisfied) {
        throw new ForbiddenException({
          statusCode: 403,
          code: "FORBIDDEN_INSUFFICIENT_PERMISSIONS",
          message: `Access denied: missing one of required permissions '${anyRequirements.map((r) => r.code).join(", ")}'`,
        });
      }
    }

    return true;
  }
}
