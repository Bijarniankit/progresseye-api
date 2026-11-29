import { z } from "zod";

export const FEATURE_CATALOG = [
  "biometric_attendance",
  "online_payments",
  "transport_gps",
  "hostel_management",
  "counseling_notes",
] as const;

export type FeatureKey = (typeof FEATURE_CATALOG)[number];

export function isValidFeatureKey(key: string): key is FeatureKey {
  return (FEATURE_CATALOG as readonly string[]).includes(key);
}

/**
 * Strict, bounded schema for optional feature configuration.
 * Rejects unknown/arbitrary JSON keys to prevent unvetted payload storage.
 */
export const featureConfigSchema = z
  .object({
    provider: z.string().trim().min(1).max(64).optional(),
    webhookUrl: z.string().url().max(255).optional(),
    threshold: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

export type FeatureConfig = z.infer<typeof featureConfigSchema>;

export const toggleFeatureSchema = z.object({
  isEnabled: z.boolean(),
  config: featureConfigSchema.optional(),
});

export type ToggleFeatureDto = z.infer<typeof toggleFeatureSchema>;
