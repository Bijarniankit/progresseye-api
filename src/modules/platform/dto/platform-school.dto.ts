import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { FEATURE_CATALOG, featureConfigSchema } from "../domain/feature-catalog";

export const CreateSchoolSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required.")
    .max(255, "Name cannot exceed 255 characters."),
  slug: z
    .string()
    .trim()
    .min(3, "Slug must be at least 3 characters.")
    .max(63, "Slug cannot exceed 63 characters.")
    .regex(
      /^[a-z0-9]+(-[a-z0-9]+)*$/,
      "Slug must contain lowercase alphanumeric characters separated by single hyphens.",
    ),
  organizationId: z.string().uuid("Invalid organization ID.").optional(),
  planSlug: z.string().trim().min(1).max(64).optional(),
});

export class CreateSchoolDto extends createZodDto(CreateSchoolSchema) {}

export const CreatePrincipalInviteSchema = z.object({
  email: z.string().trim().email("Valid email address is required.").toLowerCase(),
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

export class CreatePrincipalInviteDto extends createZodDto(CreatePrincipalInviteSchema) {}

export const ListSchoolsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(64).optional(),
});

export class ListSchoolsQueryDto extends createZodDto(ListSchoolsQuerySchema) {}

export const PlatformSchoolPlanSchema = z.object({
  slug: z.string(),
  name: z.string(),
});

export class PlatformSchoolPlanDto extends createZodDto(PlatformSchoolPlanSchema) {}

export const PlatformSchoolFeatureSchema = z.object({
  featureKey: z.enum(FEATURE_CATALOG),
  isEnabled: z.boolean(),
});

export class PlatformSchoolFeatureDto extends createZodDto(PlatformSchoolFeatureSchema) {}

export const PlatformSchoolListItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  plan: PlatformSchoolPlanSchema.nullable(),
  isActive: z.boolean(),
  createdAt: z.string(),
  features: z.array(PlatformSchoolFeatureSchema),
});

export class PlatformSchoolListItemDto extends createZodDto(PlatformSchoolListItemSchema) {}

export const PlatformSchoolListResponseSchema = z.object({
  items: z.array(PlatformSchoolListItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  limit: z.number().int(),
});

export class PlatformSchoolListResponseDto extends createZodDto(PlatformSchoolListResponseSchema) {}

export const PlatformSchoolProvisionResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  organizationId: z.string().uuid().nullable(),
});

export class PlatformSchoolProvisionResponseDto extends createZodDto(
  PlatformSchoolProvisionResponseSchema,
) {}

export const PlatformReseedRolesResponseSchema = z.object({
  success: z.boolean(),
  schoolId: z.string().uuid(),
  reseededRoles: z.number().int(),
});

export class PlatformReseedRolesResponseDto extends createZodDto(
  PlatformReseedRolesResponseSchema,
) {}

export const PlatformPrincipalInviteResponseSchema = z.object({
  email: z.string().email(),
  expiresAt: z.string(),
  message: z.string(),
});

export class PlatformPrincipalInviteResponseDto extends createZodDto(
  PlatformPrincipalInviteResponseSchema,
) {}

export const PlatformToggleFeatureResponseSchema = z.object({
  id: z.string().uuid(),
  schoolId: z.string().uuid(),
  featureKey: z.string(),
  isEnabled: z.boolean(),
  config: featureConfigSchema.nullable(),
  updatedAt: z.string(),
});

export class PlatformToggleFeatureResponseDto extends createZodDto(
  PlatformToggleFeatureResponseSchema,
) {}
