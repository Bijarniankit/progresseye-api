import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const PlatformLoginSchema = z.object({
  email: z.string().email("A valid email address is required."),
  password: z.string().min(1, "Password is required."),
});

export class PlatformLoginDto extends createZodDto(PlatformLoginSchema) {}

export const Platform2FaVerifySchema = z.object({
  code: z
    .string()
    .trim()
    .min(6, "Verification code must be at least 6 characters.")
    .max(16, "Verification code cannot exceed 16 characters."),
});

export class Platform2FaVerifyDto extends createZodDto(Platform2FaVerifySchema) {}

export const Platform2FaEnableSchema = z.object({
  code: z
    .string()
    .trim()
    .length(6, "TOTP verification code must be exactly 6 digits.")
    .regex(/^\d{6}$/, "TOTP code must consist of digits only."),
});

export class Platform2FaEnableDto extends createZodDto(Platform2FaEnableSchema) {}

export const PlatformFirstLoginPasswordSchema = z.object({
  newPassword: z.string().min(12, "New password must be at least 12 characters").max(128),
});

export class PlatformFirstLoginPasswordDto extends createZodDto(PlatformFirstLoginPasswordSchema) {}

export const PlatformAdminUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
});

export class PlatformAdminUserDto extends createZodDto(PlatformAdminUserSchema) {}

export const PlatformLoginResponseSchema = z.object({
  mustChangePassword: z.boolean().optional(),
  requires2Fa: z.boolean(),
  scope: z.enum([
    "platform_pwd_change_pending",
    "platform_2fa_pending",
    "platform_2fa_setup_pending",
  ]),
  temporaryToken: z.string(),
  expiresIn: z.number().int(),
});

export class PlatformLoginResponseDto extends createZodDto(PlatformLoginResponseSchema) {}

export const PlatformFirstLoginPasswordResponseSchema = z.object({
  mustChangePassword: z.boolean(),
  requires2Fa: z.boolean(),
  scope: z.enum(["platform_2fa_pending", "platform_2fa_setup_pending"]),
  temporaryToken: z.string(),
  expiresIn: z.number().int(),
});

export class PlatformFirstLoginPasswordResponseDto extends createZodDto(
  PlatformFirstLoginPasswordResponseSchema,
) {}

export const Platform2FaSetupResponseSchema = z.object({
  secret: z.string(),
  uri: z.string(),
});

export class Platform2FaSetupResponseDto extends createZodDto(Platform2FaSetupResponseSchema) {}

export const Platform2FaEnableResponseSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int(),
  tokenType: z.literal("Bearer"),
  recoveryCodes: z.array(z.string()),
  user: PlatformAdminUserSchema,
});

export class Platform2FaEnableResponseDto extends createZodDto(Platform2FaEnableResponseSchema) {}

export const Platform2FaVerifyResponseSchema = z.object({
  accessToken: z.string(),
  expiresIn: z.number().int(),
  tokenType: z.literal("Bearer"),
  user: PlatformAdminUserSchema,
});

export class Platform2FaVerifyResponseDto extends createZodDto(Platform2FaVerifyResponseSchema) {}
