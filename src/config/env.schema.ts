import { z } from "zod";

export const CLOUDFLARE_TEST_SECRETS = [
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
] as const;

export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_ENV: z.enum(["development", "staging", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(4000),
  API_PREFIX: z.string().default("/api/v1"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  APP_PUBLIC_URL: z.string().url().default("http://localhost:3000"),

  // Reverse Proxy configuration
  // Default is 0 (trustProxy: false) to prevent client IP spoofing when API is directly exposed.
  // Set TRUSTED_PROXY_COUNT > 0 (e.g. 1 behind AWS ALB/Cloudflare) or TRUSTED_PROXIES (CIDR list).
  TRUSTED_PROXY_COUNT: z.coerce.number().int().min(0).default(0),
  TRUSTED_PROXIES: z.string().optional(),

  // Database (Supabase PostgreSQL / Direct)
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DIRECT_URL: z.string().optional(),

  // Supabase metadata (optional for Phase 2, ready for Supabase integration)
  SUPABASE_URL: z.string().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),

  // Redis
  REDIS_HOST: z.string().default("localhost"),
  REDIS_PORT: z.coerce.number().default(6379),
  REDIS_PASSWORD: z.string().optional(),

  // Throttler
  THROTTLE_TTL: z.coerce.number().default(60000),
  THROTTLE_LIMIT: z.coerce.number().default(100),

  // Logging
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // Auth & Session Configuration (Phase 12)
  AUTH_JWT_SECRET: z.string().min(32).default("dev-jwt-secret-at-least-32-characters-long-pe"),
  AUTH_JWT_KID: z.string().default("pe-key-2026-v1"),
  AUTH_LOG_HMAC_SECRET: z.string().min(16).default("dev-auth-log-hmac-secret-min16ch"),
  AUTH_GRACE_ENC_KEY: z.string().min(32).default("dev-insecure-grace-key-min32charslong!"),
  AUTH_TOTP_ENC_KEY: z.string().min(32).default("dev-insecure-totp-key-min32charslong!"),
  DEVICE_KEY_ENC_KEY: z.string().min(32).default("dev-insecure-device-key-min32charslong!"),
  IMPORT_FINGERPRINT_SECRET: z.string().min(32).default("dev-import-fingerprint-secret-min32ch"),
  AUTH_BREACHED_PASSWORD_CHECK_ENABLED: z.enum(["true", "false"]).default("false"),

  // Legacy auth secrets (deprecated in favor of AUTH_JWT_SECRET)
  JWT_ACCESS_SECRET: z.string().min(16).default("progress-eye-dev-access-secret-32ch"),
  JWT_REFRESH_SECRET: z.string().min(16).default("progress-eye-dev-refresh-secret-32c"),

  // Public Leads & Anti-Abuse
  LEAD_IP_HMAC_SECRET: z.string().default("dev-lead-ip-hmac-secret"),
  TURNSTILE_ENABLED: z.string().default("false"),
  TURNSTILE_SECRET_KEY: z.string().default("1x0000000000000000000000000000000AA"),

  // Platform Bootstrap (Phase 13b)
  PLATFORM_BOOTSTRAP_SECRET: z.string().min(32).optional(),
  ENABLE_PLATFORM_BOOTSTRAP: z.enum(["true", "false"]).default("false"),

  // HSTS configuration override (in seconds)
  HSTS_MAX_AGE_SECONDS: z.coerce.number().int().nonnegative().optional(),
  HSTS_INCLUDE_SUBDOMAINS: z.enum(["true", "false"]).optional(),
  HSTS_PRELOAD: z.enum(["true", "false"]).optional(),

  // Diagnostics (staging/dev only)
  DIAGNOSTICS_ENABLED: z.coerce.boolean().default(false),

  // Email & Notifications (Mailpit locally: localhost:1025)
  SMTP_HOST: z.string().default("localhost"),
  SMTP_PORT: z.coerce.number().default(1025),

  // Object Storage (S3 / MinIO locally)
  S3_ENDPOINT: z.string().default("http://localhost:9000"),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().default("progresseye-private"),
  S3_ACCESS_KEY_ID: z.string().default("minioadmin"),
  S3_SECRET_ACCESS_KEY: z.string().default("minioadmin"),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("true"),
  // PDF Generation (Gotenberg locally: http://localhost:3005)
  GOTENBERG_URL: z.string().url().default("http://localhost:3005"),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default("TODO-REAL-DATA-MAIL_FROM"),
  LEAD_NOTIFICATION_RECIPIENT: z.string().default("TODO-REAL-DATA-LEAD_NOTIFICATION_RECIPIENT"),
});

export const envSchema = baseEnvSchema.superRefine((data, ctx) => {
  const isProduction = data.APP_ENV === "production" || data.NODE_ENV === "production";
  if (isProduction) {
    if (data.DIAGNOSTICS_ENABLED === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["DIAGNOSTICS_ENABLED"],
        message: "DIAGNOSTICS_ENABLED cannot be true when APP_ENV is production.",
      });
    }

    if (data.TURNSTILE_ENABLED !== "true") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TURNSTILE_ENABLED"],
        message:
          "TURNSTILE_ENABLED must be 'true' in production environment (fail-closed anti-abuse enforcement).",
      });
    }

    if (
      !data.TURNSTILE_SECRET_KEY ||
      (CLOUDFLARE_TEST_SECRETS as readonly string[]).includes(data.TURNSTILE_SECRET_KEY)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TURNSTILE_SECRET_KEY"],
        message:
          "TURNSTILE_SECRET_KEY cannot be empty or a Cloudflare test key in production. See https://developers.cloudflare.com/turnstile/troubleshooting/testing/",
      });
    }

    // Refuse weak or default AUTH_JWT_SECRET in production
    const weakJwtPatterns = ["dev-jwt-secret", "default", "secret", "progress-eye-dev", "123456"];
    if (
      !data.AUTH_JWT_SECRET ||
      data.AUTH_JWT_SECRET.length < 32 ||
      weakJwtPatterns.some((pattern) => data.AUTH_JWT_SECRET.toLowerCase().includes(pattern))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_JWT_SECRET"],
        message:
          "AUTH_JWT_SECRET must be at least 32 characters and cannot use default/weak patterns in production.",
      });
    }

    // Refuse default AUTH_LOG_HMAC_SECRET in production
    if (
      !data.AUTH_LOG_HMAC_SECRET ||
      data.AUTH_LOG_HMAC_SECRET.toLowerCase().includes("dev-auth-log-hmac")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_LOG_HMAC_SECRET"],
        message: "AUTH_LOG_HMAC_SECRET cannot use default development values in production.",
      });
    }

    // Refuse weak or default AUTH_GRACE_ENC_KEY in production
    const weakGracePatterns = [
      "dev-insecure-grace-key",
      "default",
      "secret",
      "progress-eye-dev",
      "123456",
    ];
    if (
      !data.AUTH_GRACE_ENC_KEY ||
      data.AUTH_GRACE_ENC_KEY.length < 32 ||
      weakGracePatterns.some((pattern) => data.AUTH_GRACE_ENC_KEY.toLowerCase().includes(pattern))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_GRACE_ENC_KEY"],
        message:
          "AUTH_GRACE_ENC_KEY must be at least 32 characters and cannot use default/weak patterns in production.",
      });
    }

    // Refuse weak or default DEVICE_KEY_ENC_KEY in production
    const weakDeviceKeyPatterns = ["dev-insecure-device-key", "default", "secret", "123456"];
    if (
      !data.DEVICE_KEY_ENC_KEY ||
      data.DEVICE_KEY_ENC_KEY.length < 32 ||
      weakDeviceKeyPatterns.some((pattern) =>
        data.DEVICE_KEY_ENC_KEY.toLowerCase().includes(pattern),
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["DEVICE_KEY_ENC_KEY"],
        message:
          "DEVICE_KEY_ENC_KEY must be at least 32 characters and cannot use default/weak patterns in production.",
      });
    }

    // Refuse weak or default IMPORT_FINGERPRINT_SECRET in production
    const weakImportSecretPatterns = ["dev-import-fingerprint", "default", "secret", "123456"];
    if (
      !data.IMPORT_FINGERPRINT_SECRET ||
      data.IMPORT_FINGERPRINT_SECRET.length < 32 ||
      weakImportSecretPatterns.some((pattern) =>
        data.IMPORT_FINGERPRINT_SECRET.toLowerCase().includes(pattern),
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["IMPORT_FINGERPRINT_SECRET"],
        message:
          "IMPORT_FINGERPRINT_SECRET must be at least 32 characters and cannot use default/weak patterns in production.",
      });
    }
  }

  const isProdOrStaging =
    data.APP_ENV === "production" || data.APP_ENV === "staging" || data.NODE_ENV === "production";
  if (isProdOrStaging) {
    const weakTotpPatterns = [
      "insecure",
      "default",
      "changeme",
      "secret",
      "progress-eye-dev",
      "123456",
    ];
    if (
      !data.AUTH_TOTP_ENC_KEY ||
      data.AUTH_TOTP_ENC_KEY.length < 32 ||
      weakTotpPatterns.some((pattern) => data.AUTH_TOTP_ENC_KEY.toLowerCase().includes(pattern))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AUTH_TOTP_ENC_KEY"],
        message:
          "AUTH_TOTP_ENC_KEY must be at least 32 characters and cannot use default/weak patterns in production or staging.",
      });
    }

    if (
      !data.APP_PUBLIC_URL ||
      data.APP_PUBLIC_URL.includes("localhost") ||
      data.APP_PUBLIC_URL.includes("127.0.0.1") ||
      data.APP_PUBLIC_URL.includes("0.0.0.0")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_PUBLIC_URL"],
        message:
          "APP_PUBLIC_URL cannot be missing, empty, or point at localhost/127.0.0.1 in production or staging environments.",
      });
    }
  }

  if (data.APP_ENV === "production" || data.APP_ENV === "staging") {
    if (
      !data.S3_ENDPOINT ||
      data.S3_ENDPOINT.includes("localhost") ||
      data.S3_ENDPOINT.includes("127.0.0.1")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["S3_ENDPOINT"],
        message:
          "S3_ENDPOINT must point to a real object storage endpoint in production or staging.",
      });
    }
    if (!data.S3_ACCESS_KEY_ID || data.S3_ACCESS_KEY_ID === "minioadmin") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["S3_ACCESS_KEY_ID"],
        message:
          "S3_ACCESS_KEY_ID cannot use the default minioadmin credential in production or staging.",
      });
    }
    if (!data.S3_SECRET_ACCESS_KEY || data.S3_SECRET_ACCESS_KEY === "minioadmin") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["S3_SECRET_ACCESS_KEY"],
        message:
          "S3_SECRET_ACCESS_KEY cannot use the default minioadmin credential in production or staging.",
      });
    }
    if (
      !data.GOTENBERG_URL ||
      data.GOTENBERG_URL.includes("localhost") ||
      data.GOTENBERG_URL.includes("127.0.0.1") ||
      data.GOTENBERG_URL.includes("0.0.0.0")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["GOTENBERG_URL"],
        message:
          "GOTENBERG_URL must point to a real Gotenberg PDF service in production or staging.",
      });
    }
  }
});

export type Env = z.infer<typeof baseEnvSchema>;

export function validateEnv(config: Record<string, unknown> = process.env): Env {
  const result = envSchema.safeParse(config);
  if (!result.success) {
    const errorDetails = result.error.issues
      .map((err) => `  - ${err.path.join(".")}: ${err.message}`)
      .join("\n");
    throw new Error(
      `\n❌ Configuration validation failed:\n${errorDetails}\n\nPlease check your .env configuration file.\n`,
    );
  }
  return result.data;
}
