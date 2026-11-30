import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { FastifyRequest } from "fastify";
import { PrismaService } from "../../infra/prisma/prisma.service";
import { FeatureCacheService } from "../../modules/platform/domain/feature-cache.service";
import type { FeatureKey } from "../../modules/platform/domain/feature-catalog";
import { IS_PUBLIC_KEY } from "../decorators/public.decorator";
import { REQUIRED_FEATURE_KEY } from "../decorators/require-feature.decorator";

interface RequestWithUser extends FastifyRequest {
  user?: {
    userId: string;
    schoolId: string;
    sessionId: string;
  };
}

@Injectable()
export class FeatureFlagsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
    private readonly featureCache: FeatureCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const requiredFeature = this.reflector.getAllAndOverride<FeatureKey | undefined>(
      REQUIRED_FEATURE_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredFeature) {
      return true;
    }

    const request = context.switchToHttp().getRequest<RequestWithUser>();
    const schoolId = request.user?.schoolId;
    if (!schoolId) {
      throw new UnauthorizedException("Authentication required to evaluate feature flags.");
    }

    let enabledFeatures = await this.featureCache.get(schoolId);
    if (!enabledFeatures) {
      const rows = await this.prisma.withTenant(schoolId, (tx) =>
        tx.schoolFeature.findMany({
          where: { schoolId, isEnabled: true },
          select: { featureKey: true },
        }),
      );
      enabledFeatures = rows.map((r) => r.featureKey);
      await this.featureCache.set(schoolId, enabledFeatures);
    }

    if (!enabledFeatures.includes(requiredFeature)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: "FEATURE_DISABLED",
        message: "FEATURE_DISABLED: This feature is not enabled for your school.",
      });
    }

    return true;
  }
}
