import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { hmacHash } from "../../../common/utils/sanitization";
import { AppConfigService } from "../../../config/config.service";
import { RedisService } from "../../../infra/redis/redis.service";

@Injectable()
export class AbusePreventionService {
  private readonly logger = new Logger(AbusePreventionService.name);
  private readonly hmacSecret: string;
  // Local in-memory fallbacks when Redis is offline (e.g. unit testing or standalone mode)
  private readonly memoryCache = new Map<string, { count: number; expiresAt: number }>();

  constructor(
    private readonly redisService: RedisService,
    private readonly config: AppConfigService,
  ) {
    this.hmacSecret = this.config.get("AUTH_LOG_HMAC_SECRET");
  }

  private getHmac(value: string): string {
    return hmacHash(value, this.hmacSecret);
  }

  /**
   * Checks both per-IP rate limit and account+IP pair lockout before login execution.
   * Prevents trivial Denial of Service: failed attempts from IP A lock out only IP A,
   * while legitimate user on IP B remains able to log in.
   */
  async checkPreLogin(ip: string, email: string, schoolId: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);

    // 1. Per-IP Rate Limit (Max 20 attempts per 15 min across any accounts)
    const ipAttempts = await this.getCounter(`ratelimit:auth:ip:${ipHmac}`);
    if (ipAttempts >= 20) {
      this.logger.warn({
        event: "platform_audit",
        action: "AUTH.IP_BLOCKED",
        ipHmac,
        reason: "Per-IP rate limit exceeded",
      });
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message:
            "Too many authentication attempts from this network. Please try again in 15 minutes.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 2. Account + IP Pair Lockout (Max 5 failed attempts per IP for this specific account)
    const pairKey = `ratelimit:auth:pair:${schoolId}:${emailHmac}:${ipHmac}`;
    const pairAttempts = await this.getCounter(pairKey);
    if (pairAttempts >= 5) {
      this.logger.warn({
        event: "tenant_audit",
        action: "AUTH.ACCOUNT_IP_LOCKED",
        schoolId,
        emailHmac,
        ipHmac,
        reason: "Max account attempts from this IP reached",
      });
      // Generic error response to prevent user existence enumeration
      throw new UnauthorizedException("Invalid credentials.");
    }

    // 3. Per-Account Across-IP Cap (Progressive Delay, No Hard Lock)
    // Prevents an attacker rotating IPs from brute-forcing an account without limit.
    // Progressive delay slows down botnets without causing Denial of Service for the victim.
    const accountKey = `ratelimit:auth:account:${schoolId}:${emailHmac}`;
    const accountAttempts = await this.getCounter(accountKey);
    if (accountAttempts >= 5) {
      // 5 attempts: 200ms; 6: 400ms; 7: 800ms; 8: 1600ms; max: 2000ms
      const delayMs = Math.min(200 * 2 ** (accountAttempts - 5), 2000);
      this.logger.warn({
        event: "tenant_audit",
        action: "AUTH.ACCOUNT_ROTATING_IP_THROTTLED",
        schoolId,
        emailHmac,
        accountAttempts,
        delayMs,
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  /**
   * Records a failed login attempt for the client IP, the (account, IP) pair,
   * and the per-account counter across all IPs.
   */
  async recordFailedLogin(ip: string, email: string, schoolId: string): Promise<number> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);

    await this.incrementCounter(`ratelimit:auth:ip:${ipHmac}`, 900); // 15 min
    const pairKey = `ratelimit:auth:pair:${schoolId}:${emailHmac}:${ipHmac}`;
    const pairAttempts = await this.incrementCounter(pairKey, 900); // 15 min

    const accountKey = `ratelimit:auth:account:${schoolId}:${emailHmac}`;
    await this.incrementCounter(accountKey, 900); // 15 min

    return pairAttempts;
  }

  /**
   * Resets the account+IP lockout and account-wide throttler counters upon successful authentication.
   */
  async recordSuccessfulLogin(ip: string, email: string, schoolId: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);
    const pairKey = `ratelimit:auth:pair:${schoolId}:${emailHmac}:${ipHmac}`;
    const accountKey = `ratelimit:auth:account:${schoolId}:${emailHmac}`;
    await this.deleteKey(pairKey);
    await this.deleteKey(accountKey);
  }

  /**
   * Asserts that the distributed Redis cache is connected and ready.
   * Multi-instance safe: prevents split-brain session family revocation across API instances.
   * Throws 503 Service Unavailable if Redis is disconnected.
   */
  async assertRedisAvailable(): Promise<void> {
    const client = this.redisService.getClient();
    if (!client) {
      this.logger.error({
        event: "platform_audit",
        action: "AUTH.CACHE_UNAVAILABLE",
        message:
          "Redis distributed cache is unavailable; halting refresh rotation to prevent multi-instance family revocation.",
      });
      throw new ServiceUnavailableException(
        "Authentication service cache is currently unavailable. Please retry shortly.",
      );
    }
    if (client.status === "wait") {
      await client.connect().catch(() => {});
    }
    if (client.status !== "ready") {
      this.logger.error({
        event: "platform_audit",
        action: "AUTH.CACHE_UNAVAILABLE",
        message:
          "Redis distributed cache is unavailable; halting refresh rotation to prevent multi-instance family revocation.",
      });
      throw new ServiceUnavailableException(
        "Authentication service cache is currently unavailable. Please retry shortly.",
      );
    }
  }

  getEncryptionKey(overrideKey?: string): Buffer {
    const keyString = overrideKey ?? this.config.get("AUTH_GRACE_ENC_KEY");
    if (!keyString || keyString.length < 32) {
      throw new ServiceUnavailableException(
        "AUTH_GRACE_ENC_KEY is not configured or does not meet minimum 32-character requirement",
      );
    }
    return createHash("sha256").update(keyString).digest();
  }

  encryptGracePayload(data: Record<string, unknown>, overrideKey?: string): string {
    const key = this.getEncryptionKey(overrideKey);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
  }

  decryptGracePayload(payload: string, overrideKey?: string): Record<string, unknown> | null {
    try {
      const parts = payload.split(":");
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
      const [ivHex, tagHex, cipherHex] = parts as [string, string, string];
      const key = this.getEncryptionKey(overrideKey);
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(cipherHex, "hex")),
        decipher.final(),
      ]);
      return JSON.parse(decrypted.toString("utf8"));
    } catch {
      return null;
    }
  }

  /**
   * Stores an encrypted successor token pair during refresh for the 10-second grace window.
   * Multi-instance safe across API nodes via Redis, encrypted at rest with AES-256-GCM.
   * If Redis is unavailable, throws 503 Service Unavailable to prevent split-brain family revocation.
   */
  async cacheSuccessorToken(
    tokenHash: string,
    data: Record<string, unknown>,
    ttlSeconds = 10,
  ): Promise<void> {
    await this.assertRedisAvailable();
    const key = `auth:grace:${tokenHash}`;
    const encrypted = this.encryptGracePayload(data);
    const client = this.redisService.getClient()!;
    await client.setex(key, ttlSeconds, encrypted);
  }

  /**
   * Retrieves and decrypts the cached successor token pair if within the 10-second grace window.
   * If Redis is unavailable, throws 503 Service Unavailable.
   */
  async getSuccessorToken(tokenHash: string): Promise<Record<string, unknown> | null> {
    await this.assertRedisAvailable();
    const key = `auth:grace:${tokenHash}`;
    const client = this.redisService.getClient()!;
    const rawEncrypted = await client.get(key);
    if (!rawEncrypted) return null;
    return this.decryptGracePayload(rawEncrypted);
  }

  // --- Pre-Auth & Account Lifecycle Rate Limits (Phase 12b) ---

  async checkForgotPasswordRateLimit(ip: string, email: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);

    const ipAttempts = await this.getCounter(`ratelimit:auth:forgot:ip:${ipHmac}`);
    if (ipAttempts >= 10) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message: "Too many password reset requests from this network. Please try again later.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const pairAttempts = await this.getCounter(`ratelimit:auth:forgot:pair:${emailHmac}:${ipHmac}`);
    if (pairAttempts >= 3) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message: "Too many password reset requests for this email. Please try again later.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async recordForgotPasswordAttempt(ip: string, email: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);
    await this.incrementCounter(`ratelimit:auth:forgot:ip:${ipHmac}`, 15 * 60);
    await this.incrementCounter(`ratelimit:auth:forgot:pair:${emailHmac}:${ipHmac}`, 15 * 60);
  }

  async checkResetPasswordRateLimit(ip: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const attempts = await this.getCounter(`ratelimit:auth:reset:ip:${ipHmac}`);
    if (attempts >= 10) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message: "Too many password reset attempts. Please try again later.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async recordResetPasswordAttempt(ip: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    await this.incrementCounter(`ratelimit:auth:reset:ip:${ipHmac}`, 15 * 60);
  }

  async checkResendVerificationRateLimit(ip: string, email: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);
    const pairAttempts = await this.getCounter(`ratelimit:auth:resend:pair:${emailHmac}:${ipHmac}`);
    if (pairAttempts >= 3) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message: "Too many verification requests for this email. Please try again later.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async recordResendVerificationAttempt(ip: string, email: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const emailHmac = this.getHmac(email);
    await this.incrementCounter(`ratelimit:auth:resend:pair:${emailHmac}:${ipHmac}`, 15 * 60);
  }

  async checkInviteJoinRateLimit(ip: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    const attempts = await this.getCounter(`ratelimit:auth:join:ip:${ipHmac}`);
    if (attempts >= 10) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: "Too Many Requests",
          message: "Too many invitation processing attempts. Please try again later.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async recordInviteJoinAttempt(ip: string): Promise<void> {
    const ipHmac = this.getHmac(ip);
    await this.incrementCounter(`ratelimit:auth:join:ip:${ipHmac}`, 15 * 60);
  }

  // --- Redis & Memory Helper Methods ---

  private async getCounter(key: string): Promise<number> {
    const client = this.redisService.getClient();
    if (client && client.status === "ready") {
      try {
        const val = await client.get(key);
        return val ? Number.parseInt(val, 10) : 0;
      } catch {
        // fallback
      }
    }
    const mem = this.memoryCache.get(key);
    if (!mem) return 0;
    if (Date.now() > mem.expiresAt) {
      this.memoryCache.delete(key);
      return 0;
    }
    return mem.count;
  }

  private async incrementCounter(key: string, ttlSeconds: number): Promise<number> {
    const client = this.redisService.getClient();
    if (client && client.status === "ready") {
      try {
        const count = await client.incr(key);
        if (count === 1) {
          await client.expire(key, ttlSeconds);
        }
        return count;
      } catch {
        // fallback
      }
    }
    const now = Date.now();
    const existing = this.memoryCache.get(key);
    if (!existing || now > existing.expiresAt) {
      this.memoryCache.set(key, { count: 1, expiresAt: now + ttlSeconds * 1000 });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }

  private async deleteKey(key: string): Promise<void> {
    const client = this.redisService.getClient();
    if (client && client.status === "ready") {
      try {
        await client.del(key);
        return;
      } catch {
        // fallback
      }
    }
    this.memoryCache.delete(key);
  }
}
