import { SetMetadata } from "@nestjs/common";
import type { FeatureKey } from "../../modules/platform/domain/feature-catalog";

export const REQUIRED_FEATURE_KEY = "required_feature_key";

export const RequireFeature = (featureKey: FeatureKey) =>
  SetMetadata(REQUIRED_FEATURE_KEY, featureKey);
