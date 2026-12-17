import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const createRoleSchema = z.object({
  name: z.string().min(2, "Role name must be at least 2 characters").max(50),
  slug: z
    .string()
    .min(2)
    .max(50)
    .regex(
      /^[a-z0-9_-]+$/,
      "Slug must contain only lowercase letters, numbers, hyphens, and underscores",
    ),
  description: z.string().max(255).optional(),
  permissionCodes: z.array(z.string().min(3)).min(1, "At least one permission is required"),
});

export class CreateRoleDto extends createZodDto(createRoleSchema) {}

export const updateRoleSchema = z.object({
  name: z.string().min(2).max(50).optional(),
  description: z.string().max(255).optional(),
  permissionCodes: z.array(z.string().min(3)).optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
});

export class UpdateRoleDto extends createZodDto(updateRoleSchema) {}

export const cloneRoleSchema = z.object({
  name: z.string().min(2, "Role name must be at least 2 characters").max(50),
  slug: z
    .string()
    .min(2)
    .max(50)
    .regex(
      /^[a-z0-9_-]+$/,
      "Slug must contain only lowercase letters, numbers, hyphens, and underscores",
    ),
  description: z.string().max(255).optional(),
});

export class CloneRoleDto extends createZodDto(cloneRoleSchema) {}

export const assignRoleSchema = z.object({
  userId: z.string().uuid("Invalid user ID UUID"),
  roleId: z.string().uuid("Invalid role ID UUID"),
});

export class AssignRoleDto extends createZodDto(assignRoleSchema) {}

export const ListUsersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).optional(),
});

export class ListUsersQueryDto extends createZodDto(ListUsersQuerySchema) {}

export const EnabledFeaturesResponseSchema = z.object({
  enabledFeatures: z.array(z.string()),
});

export class EnabledFeaturesResponseDto extends createZodDto(EnabledFeaturesResponseSchema) {}

export const PermissionCatalogItemSchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  module: z.string(),
  description: z.string().nullable(),
  createdAt: z.string(),
});

export class PermissionCatalogItemDto extends createZodDto(PermissionCatalogItemSchema) {}

export const RoleListItemSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  isSystem: z.boolean(),
  permissionsCount: z.number().int(),
  usersCount: z.number().int(),
  requires2Fa: z.boolean(),
  createdAt: z.string(),
});

export class RoleListItemDto extends createZodDto(RoleListItemSchema) {}

export const RoleDetailSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  isSystem: z.boolean(),
  permissions: z.array(z.string()),
  requires2Fa: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export class RoleDetailDto extends createZodDto(RoleDetailSchema) {}

export const RoleCreatedResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  isSystem: z.boolean(),
  permissions: z.array(z.string()),
});

export class RoleCreatedResponseDto extends createZodDto(RoleCreatedResponseSchema) {}

export const RoleUpdatedResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  isSystem: z.boolean(),
  permissions: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export class RoleUpdatedResponseDto extends createZodDto(RoleUpdatedResponseSchema) {}

export const RoleActionResponseSchema = z.object({
  success: z.boolean(),
});

export class RoleActionResponseDto extends createZodDto(RoleActionResponseSchema) {}

export const DeactivateUserResponseSchema = z.object({
  success: z.boolean(),
  message: z.string().optional(),
});

export class DeactivateUserResponseDto extends createZodDto(DeactivateUserResponseSchema) {}

export const EffectivePermissionsResponseSchema = z.object({
  permissions: z.array(z.string()),
  roles: z.array(z.string()),
});

export class EffectivePermissionsResponseDto extends createZodDto(
  EffectivePermissionsResponseSchema,
) {}

export const UserDirectoryItemSchema = z.object({
  id: z.string().uuid(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string().email(),
  isActive: z.boolean(),
  isTwoFactorEnabled: z.boolean(),
  roleSlugs: z.array(z.string()),
  createdAt: z.string(),
});

export class UserDirectoryItemDto extends createZodDto(UserDirectoryItemSchema) {}

export const UserListResponseSchema = z.object({
  items: z.array(UserDirectoryItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  limit: z.number().int(),
});

export class UserListResponseDto extends createZodDto(UserListResponseSchema) {}
