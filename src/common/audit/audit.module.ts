import { Global, Module } from "@nestjs/common";
import { FeatureCacheService } from "../../modules/platform/domain/feature-cache.service";
import { FeatureFlagsGuard } from "../guards/feature-flags.guard";
import { AuditContextService } from "./audit-context.service";

@Global()
@Module({
  providers: [AuditContextService, FeatureCacheService, FeatureFlagsGuard],
  exports: [AuditContextService, FeatureCacheService, FeatureFlagsGuard],
})
export class AuditModule {}
