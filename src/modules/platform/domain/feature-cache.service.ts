import { Injectable, Logger } from "@nestjs/common";
import { RedisService } from "../../../infra/redis/redis.service";

@Injectable()
export class FeatureCacheService {
  private readonly logger = new Logger(FeatureCacheService.name);
  private readonly TTL_SECONDS = 15 * 60;
  private readonly TIMEOUT_MS = 250;

  constructor(private readonly redisService: RedisService) {}

  async get(schoolId: string): Promise<string[] | null> {
    const client = this.redisService.getClient();
    if (!client || client.status !== "ready") {
      return null;
    }

    const key = `feature:school:${schoolId}`;
    let timer: NodeJS.Timeout | undefined;
    try {
      const getPromise = client.get(key);
      const timeoutPromise = new Promise<null>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis get timeout")), this.TIMEOUT_MS);
      });

      const raw = await Promise.race([getPromise, timeoutPromise]);
      if (!raw) return null;
      return JSON.parse(raw as string) as string[];
    } catch (err) {
      this.logger.warn(`Feature cache read failure for ${key}: ${(err as Error).message}`);
      return null;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  async set(schoolId: string, enabledFeatures: string[]): Promise<void> {
    const client = this.redisService.getClient();
    if (!client || client.status !== "ready") {
      return;
    }

    const key = `feature:school:${schoolId}`;
    let timer: NodeJS.Timeout | undefined;
    try {
      const setPromise = client.setex(key, this.TTL_SECONDS, JSON.stringify(enabledFeatures));
      const timeoutPromise = new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Redis set timeout")), this.TIMEOUT_MS);
      });

      await Promise.race([setPromise, timeoutPromise]);
    } catch (err) {
      this.logger.warn(`Feature cache write failure for ${key}: ${(err as Error).message}`);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Evicts cached feature flags for a school.
   * Logs at ERROR level and throws on failure to roll back the calling DB transaction (13a semantics).
   */
  async evictSchoolFeatures(schoolId: string): Promise<void> {
    const client = this.redisService.getClient();
    const key = `feature:school:${schoolId}`;
    if (!client || client.status !== "ready") {
      const err = new Error("Redis client not available for feature cache eviction");
      this.logger.error(`Feature cache evict failure for ${key}: ${err.message}`);
      throw err;
    }

    try {
      await client.del(key);
    } catch (err) {
      this.logger.error(`Feature cache evict failure for ${key}: ${(err as Error).message}`);
      throw err;
    }
  }
}
