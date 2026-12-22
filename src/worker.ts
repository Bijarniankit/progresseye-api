import { Queue } from "bullmq";
import { AppConfigService } from "./config/config.service";
import { validateEnv } from "./config/env.schema";
import { PrismaService } from "./infra/prisma/prisma.service";
import { S3StorageService } from "./infra/storage/s3-storage.service";
import {
  CLEANUP_UNCONFIRMED_PHOTOS_JOB,
  createPhotoWorker,
  PEOPLE_PHOTO_QUEUE,
} from "./modules/people/infra/photo-worker.processor";

async function bootstrapWorker() {
  const env = validateEnv(process.env);
  const redisHost = env.REDIS_HOST;
  const redisPort = env.REDIS_PORT;

  console.log(
    `[ProgressEye Worker] Starting background worker... Redis: ${redisHost}:${redisPort}`,
  );

  const prisma = new PrismaService();
  await prisma.$connect();
  const configService = new AppConfigService();
  const storage = new S3StorageService(configService);
  const photoWorker = createPhotoWorker(redisHost, redisPort, prisma, storage);

  const cleanupQueue = new Queue(PEOPLE_PHOTO_QUEUE, {
    connection: { host: redisHost, port: redisPort, maxRetriesPerRequest: null },
  });
  await cleanupQueue.upsertJobScheduler(
    "cleanup-unconfirmed-photos-hourly",
    { every: 60 * 60 * 1000 },
    { name: CLEANUP_UNCONFIRMED_PHOTOS_JOB, data: {} },
  );

  const shutdown = async (signal: string) => {
    console.log(`[ProgressEye Worker] Received ${signal}, shutting down gracefully...`);
    await photoWorker.close();
    await cleanupQueue.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  console.log("[ProgressEye Worker] Worker ready for queue processors.");
}

bootstrapWorker().catch((err) => {
  console.error("[ProgressEye Worker] Fatal worker boot error:", err);
  process.exit(1);
});
