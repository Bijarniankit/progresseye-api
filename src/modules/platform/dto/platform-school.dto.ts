import { z } from "zod";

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

export type CreateSchoolDto = z.infer<typeof CreateSchoolSchema>;

export const CreatePrincipalInviteSchema = z.object({
  email: z.string().trim().email("Valid email address is required.").toLowerCase(),
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

export type CreatePrincipalInviteDto = z.infer<typeof CreatePrincipalInviteSchema>;

export const ListSchoolsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(64).optional(),
});

export type ListSchoolsQueryDto = z.infer<typeof ListSchoolsQuerySchema>;
