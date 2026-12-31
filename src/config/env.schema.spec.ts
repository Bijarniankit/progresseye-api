import { validateEnv } from "./env.schema";

describe("Environment Configuration Validation", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("should fail validation with clear error message when required variables are missing", () => {
    expect(() => validateEnv({})).toThrow(/Configuration validation failed:.*DATABASE_URL/s);
  });

  it("should succeed and apply sensible defaults when valid configuration is provided", () => {
    const validConfig = {
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test_db",
    };

    const env = validateEnv(validConfig);
    expect(env.DATABASE_URL).toBe(validConfig.DATABASE_URL);
    expect(env.PORT).toBe(4000);
    expect(env.API_PREFIX).toBe("/api/v1");
    expect(env.THROTTLE_LIMIT).toBe(100);
    expect(env.THROTTLE_TTL).toBe(60000);
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.TRUSTED_PROXY_COUNT).toBe(0);
    expect(env.TRUSTED_PROXIES).toBeUndefined();
    expect(env.DIAGNOSTICS_ENABLED).toBe(false);
  });

  describe("Diagnostics Opt-In and Production Guard", () => {
    it("should allow DIAGNOSTICS_ENABLED=true in development or staging", () => {
      const env = validateEnv({
        APP_ENV: "staging",
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/staging_db",
        DIAGNOSTICS_ENABLED: "true",
        APP_PUBLIC_URL: "https://staging.progresseye.com",
        AUTH_TOTP_ENC_KEY: "staging-totp-encryption-key-sample-32chars",
        S3_ENDPOINT: "https://s3.staging.progresseye.com",
        S3_ACCESS_KEY_ID: "staging-s3-access-key",
        S3_SECRET_ACCESS_KEY: "staging-s3-secret-key",
        GOTENBERG_URL: "https://gotenberg.staging.progresseye.com",
      });
      expect(env.DIAGNOSTICS_ENABLED).toBe(true);
    });

    it("should reject DIAGNOSTICS_ENABLED=true when APP_ENV is production", () => {
      expect(() =>
        validateEnv({
          APP_ENV: "production",
          NODE_ENV: "production",
          DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/prod_db",
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          DIAGNOSTICS_ENABLED: "true",
        }),
      ).toThrow(/DIAGNOSTICS_ENABLED cannot be true when APP_ENV is production/);
    });
  });

  describe("Turnstile Fail-Closed Enforcement in Production", () => {
    const baseProdConfig = {
      APP_ENV: "production",
      NODE_ENV: "production",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/prod_db",
      AUTH_JWT_SECRET: "prod-secure-random-32char-token-signing-key-sample",
      AUTH_LOG_HMAC_SECRET: "prod-secure-hmac-salt-key-sample",
      AUTH_GRACE_ENC_KEY: "prod-secure-random-32char-grace-encryption-key-sample",
      AUTH_TOTP_ENC_KEY: "prod-secure-random-32char-totp-encryption-key-sample",
      DEVICE_KEY_ENC_KEY: "prod-secure-random-32char-device-encryption-key-sample",
      APP_PUBLIC_URL: "https://app.progresseye.com",
      S3_ENDPOINT: "https://s3.progresseye.com",
      S3_ACCESS_KEY_ID: "prod-s3-access-key",
      S3_SECRET_ACCESS_KEY: "prod-s3-secret-key",
      GOTENBERG_URL: "https://gotenberg.progresseye.com",
      IMPORT_FINGERPRINT_SECRET: "prod-import-fp-key-a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
    };

    it("should reject startup in production if TURNSTILE_ENABLED is not 'true'", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "false",
        }),
      ).toThrow(/TURNSTILE_ENABLED must be 'true' in production environment/);
    });

    it("should reject startup in production if TURNSTILE_SECRET_KEY is the 1x test secret", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
        }),
      ).toThrow(/TURNSTILE_SECRET_KEY cannot be empty or a Cloudflare test key in production/);
    });

    it("should reject startup in production if TURNSTILE_SECRET_KEY is the 2x or 3x test secret", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "2x0000000000000000000000000000000AA",
        }),
      ).toThrow(/https:\/\/developers\.cloudflare\.com\/turnstile\/troubleshooting\/testing\//);

      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "3x0000000000000000000000000000000AA",
        }),
      ).toThrow(/https:\/\/developers\.cloudflare\.com\/turnstile\/troubleshooting\/testing\//);
    });

    it("should succeed in production when TURNSTILE_ENABLED is 'true' and a non-test secret key is provided", () => {
      const env = validateEnv({
        ...baseProdConfig,
        TURNSTILE_ENABLED: "true",
        TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
      });
      expect(env.APP_ENV).toBe("production");
      expect(env.TURNSTILE_ENABLED).toBe("true");
      expect(env.TURNSTILE_SECRET_KEY).toBe("0x4AAAAAAAxRealCloudflareSecretKeyExample");
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          DEVICE_KEY_ENC_KEY: "dev-insecure-device-key-min32charslong!",
        }),
      ).toThrow(/DEVICE_KEY_ENC_KEY must be at least 32 characters/);
    });

    it("should reject startup in production if AUTH_JWT_SECRET is weak or default", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_JWT_SECRET: "dev-jwt-secret-at-least-32-characters-long-pe",
        }),
      ).toThrow(
        /AUTH_JWT_SECRET must be at least 32 characters and cannot use default\/weak patterns in production/,
      );

      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_JWT_SECRET: "too-short",
        }),
      ).toThrow(
        /AUTH_JWT_SECRET must be at least 32 characters and cannot use default\/weak patterns in production/,
      );
    });

    it("should reject startup in production if AUTH_LOG_HMAC_SECRET is default", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_LOG_HMAC_SECRET: "dev-auth-log-hmac-secret-min16ch",
        }),
      ).toThrow(/AUTH_LOG_HMAC_SECRET cannot use default development values in production/);
    });

    it("should reject startup in production if IMPORT_FINGERPRINT_SECRET is weak or default", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          IMPORT_FINGERPRINT_SECRET: "dev-import-fingerprint-secret-min32ch",
        }),
      ).toThrow(/IMPORT_FINGERPRINT_SECRET must be at least 32 characters/);

      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          IMPORT_FINGERPRINT_SECRET: "too-short",
        }),
      ).toThrow(/IMPORT_FINGERPRINT_SECRET must be at least 32 characters/);
    });

    it("should reject startup in production if AUTH_GRACE_ENC_KEY is weak or default", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_GRACE_ENC_KEY: "dev-insecure-grace-key-min32charslong!",
        }),
      ).toThrow(
        /AUTH_GRACE_ENC_KEY must be at least 32 characters and cannot use default\/weak patterns in production/,
      );

      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_GRACE_ENC_KEY: "too-short",
        }),
      ).toThrow(
        /AUTH_GRACE_ENC_KEY must be at least 32 characters and cannot use default\/weak patterns in production/,
      );
    });

    it("should reject startup in production if AUTH_TOTP_ENC_KEY is weak or default", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_TOTP_ENC_KEY: "dev-insecure-totp-key-min32charslong!",
        }),
      ).toThrow(
        /AUTH_TOTP_ENC_KEY must be at least 32 characters and cannot use default\/weak patterns in production or staging/,
      );

      expect(() =>
        validateEnv({
          ...baseProdConfig,
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_TOTP_ENC_KEY: "too-short",
        }),
      ).toThrow(
        /AUTH_TOTP_ENC_KEY must be at least 32 characters and cannot use default\/weak patterns in production or staging/,
      );
    });

    it("should reject startup in staging if AUTH_TOTP_ENC_KEY is weak or default", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          APP_ENV: "staging",
          NODE_ENV: "development",
          AUTH_TOTP_ENC_KEY: "dev-insecure-totp-key-min32charslong!",
        }),
      ).toThrow(
        /AUTH_TOTP_ENC_KEY must be at least 32 characters and cannot use default\/weak patterns in production or staging/,
      );
    });

    it("should hit production guards when APP_ENV is staging but NODE_ENV is production", () => {
      expect(() =>
        validateEnv({
          ...baseProdConfig,
          APP_ENV: "staging",
          NODE_ENV: "production",
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          AUTH_GRACE_ENC_KEY: "dev-insecure-grace-key-min32charslong!",
        }),
      ).toThrow(
        /AUTH_GRACE_ENC_KEY must be at least 32 characters and cannot use default\/weak patterns in production/,
      );
    });
  });

  describe("HSTS_MAX_AGE_SECONDS configuration", () => {
    it("should accept valid non-negative integer for HSTS_MAX_AGE_SECONDS", () => {
      const env = validateEnv({
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test_db",
        HSTS_MAX_AGE_SECONDS: "604800",
      });
      expect(env.HSTS_MAX_AGE_SECONDS).toBe(604800);
    });

    it("should reject negative values for HSTS_MAX_AGE_SECONDS", () => {
      expect(() =>
        validateEnv({
          DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test_db",
          HSTS_MAX_AGE_SECONDS: "-1",
        }),
      ).toThrow(/Configuration validation failed:.*HSTS_MAX_AGE_SECONDS/s);
    });

    it("should accept valid boolean string flags for HSTS_INCLUDE_SUBDOMAINS and HSTS_PRELOAD", () => {
      const env = validateEnv({
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test_db",
        HSTS_INCLUDE_SUBDOMAINS: "true",
        HSTS_PRELOAD: "false",
      });
      expect(env.HSTS_INCLUDE_SUBDOMAINS).toBe("true");
      expect(env.HSTS_PRELOAD).toBe("false");
    });

    it("should default HSTS_INCLUDE_SUBDOMAINS and HSTS_PRELOAD to undefined", () => {
      const env = validateEnv({
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test_db",
      });
      expect(env.HSTS_INCLUDE_SUBDOMAINS).toBeUndefined();
      expect(env.HSTS_PRELOAD).toBeUndefined();
    });
  });

  describe("APP_PUBLIC_URL Configuration & Production/Staging Guard", () => {
    it("should default to http://localhost:3000 in development", () => {
      const env = validateEnv({
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/test_db",
      });
      expect(env.APP_PUBLIC_URL).toBe("http://localhost:3000");
    });

    it("should reject APP_PUBLIC_URL pointing at localhost in production", () => {
      expect(() =>
        validateEnv({
          APP_ENV: "production",
          NODE_ENV: "production",
          DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/prod_db",
          AUTH_JWT_SECRET: "prod-secure-random-32char-token-signing-key-sample",
          AUTH_LOG_HMAC_SECRET: "prod-secure-hmac-salt-key-sample",
          AUTH_GRACE_ENC_KEY: "prod-secure-random-32char-grace-encryption-key-sample",
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
          APP_PUBLIC_URL: "http://localhost:3000",
        }),
      ).toThrow(
        /APP_PUBLIC_URL cannot be missing, empty, or point at localhost\/127.0.0.1 in production or staging/,
      );
    });

    it("should reject APP_PUBLIC_URL pointing at localhost in staging", () => {
      expect(() =>
        validateEnv({
          APP_ENV: "staging",
          DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/staging_db",
          AUTH_JWT_SECRET: "staging-secure-random-32char-token-signing-key",
          AUTH_LOG_HMAC_SECRET: "staging-secure-hmac-salt-key-sample",
          AUTH_GRACE_ENC_KEY: "staging-secure-random-32char-grace-enc-key",
          APP_PUBLIC_URL: "http://127.0.0.1:3000",
        }),
      ).toThrow(
        /APP_PUBLIC_URL cannot be missing, empty, or point at localhost\/127.0.0.1 in production or staging/,
      );
    });

    it("should accept valid public HTTPS URL in production and staging", () => {
      const env = validateEnv({
        APP_ENV: "staging",
        DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/staging_db",
        AUTH_JWT_SECRET: "staging-secure-random-32char-token-signing-key",
        AUTH_LOG_HMAC_SECRET: "staging-secure-hmac-salt-key-sample",
        AUTH_GRACE_ENC_KEY: "staging-secure-random-32char-grace-enc-key",
        AUTH_TOTP_ENC_KEY: "staging-totp-encryption-key-sample-32chars",
        APP_PUBLIC_URL: "https://staging.progresseye.com",
        S3_ENDPOINT: "https://s3.staging.progresseye.com",
        S3_ACCESS_KEY_ID: "staging-s3-access-key",
        S3_SECRET_ACCESS_KEY: "staging-s3-secret-key",
        GOTENBERG_URL: "https://gotenberg.staging.progresseye.com",
      });
      expect(env.APP_PUBLIC_URL).toBe("https://staging.progresseye.com");
    });

    it("should reject default localhost/minioadmin S3 credentials in production and staging", () => {
      expect(() =>
        validateEnv({
          APP_ENV: "production",
          NODE_ENV: "production",
          DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/prod_db",
          AUTH_JWT_SECRET: "prod-secure-random-32char-token-signing-key-sample",
          AUTH_LOG_HMAC_SECRET: "prod-secure-hmac-salt-key-sample",
          AUTH_GRACE_ENC_KEY: "prod-secure-random-32char-grace-encryption-key-sample",
          AUTH_TOTP_ENC_KEY: "prod-secure-random-32char-totp-encryption-key-sample",
          APP_PUBLIC_URL: "https://app.progresseye.com",
          TURNSTILE_ENABLED: "true",
          TURNSTILE_SECRET_KEY: "0x4AAAAAAAxRealCloudflareSecretKeyExample",
        }),
      ).toThrow(
        /S3_ENDPOINT must point to a real object storage endpoint in production or staging/,
      );
    });

    it("should reject default localhost GOTENBERG_URL in production and staging", () => {
      expect(() =>
        validateEnv({
          APP_ENV: "staging",
          DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/staging_db",
          AUTH_JWT_SECRET: "staging-secure-random-32char-token-signing-key",
          AUTH_LOG_HMAC_SECRET: "staging-secure-hmac-salt-key-sample",
          AUTH_GRACE_ENC_KEY: "staging-secure-random-32char-grace-enc-key",
          AUTH_TOTP_ENC_KEY: "staging-totp-encryption-key-sample-32chars",
          APP_PUBLIC_URL: "https://staging.progresseye.com",
          S3_ENDPOINT: "https://s3.staging.progresseye.com",
          S3_ACCESS_KEY_ID: "staging-s3-access-key",
          S3_SECRET_ACCESS_KEY: "staging-s3-secret-key",
          GOTENBERG_URL: "http://localhost:3005",
        }),
      ).toThrow(
        /GOTENBERG_URL must point to a real Gotenberg PDF service in production or staging/,
      );
    });
  });
});
