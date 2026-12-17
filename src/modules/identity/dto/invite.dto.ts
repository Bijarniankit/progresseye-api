import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const CreateStaffInviteSchema = z.object({
  roleId: z.string().uuid("Valid role UUID is required"),
  email: z.string().trim().email("Valid email address is required").toLowerCase(),
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

export class CreateStaffInviteDto extends createZodDto(CreateStaffInviteSchema) {}

export const JoinInviteSchema = z.object({
  token: z.string().trim().min(1, "Invitation token is required"),
  password: z.string().min(12, "Password must be at least 12 characters").max(128),
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

export class JoinInviteDto extends createZodDto(JoinInviteSchema) {}

export const StaffInviteResponseSchema = z.object({
  id: z.string().uuid().optional(),
  schoolId: z.string().uuid().optional(),
  roleSlug: z.string().optional(),
  email: z.string().email(),
  expiresAt: z.string(),
  message: z.string(),
});

export class StaffInviteResponseDto extends createZodDto(StaffInviteResponseSchema) {}
