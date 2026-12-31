import { Queue } from "bullmq";
import { AppConfigService } from "./config/config.service";
import { validateEnv } from "./config/env.schema";
import { PrismaService } from "./infra/prisma/prisma.service";
import { S3StorageService } from "./infra/storage/s3-storage.service";
import { GotenbergService } from "./modules/assessment/infra/gotenberg.service";
import { createReportCardWorker } from "./modules/assessment/infra/report-card-worker.processor";
import {
  ATTENDANCE_MAINTENANCE_QUEUE,
  createAttendanceMaintenanceWorker,
  ENSURE_PARTITIONS_JOB,
  PROCESS_OUTBOX_JOB,
} from "./modules/attendance/infra/attendance-maintenance.processor";
import { ImportsService } from "./modules/imports/application/imports.service";
import {
  createImportWorker,
  IMPORT_CLEANUP_JOB,
  IMPORT_STUCK_SWEEP_JOB,
  ImportQueueService,
  PEOPLE_IMPORT_QUEUE,
} from "./modules/imports/infra/import-worker.processor";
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
  const gotenberg = new GotenbergService(configService);
  const importQueueService = new ImportQueueService(configService);
  const importsService = new ImportsService(prisma, storage, importQueueService, configService);
  const photoWorker = createPhotoWorker(redisHost, redisPort, prisma, storage);
  const importWorker = createImportWorker(redisHost, redisPort, importsService, prisma, storage);
  const attendanceWorker = createAttendanceMaintenanceWorker(redisHost, redisPort, prisma);
  const reportCardWorker = createReportCardWorker(redisHost, redisPort, prisma, storage, gotenberg);

  const cleanupQueue = new Queue(PEOPLE_PHOTO_QUEUE, {
    connection: { host: redisHost, port: redisPort, maxRetriesPerRequest: null },
  });
  await cleanupQueue.upsertJobScheduler(
    "cleanup-unconfirmed-photos-hourly",
    { every: 60 * 60 * 1000 },
    { name: CLEANUP_UNCONFIRMED_PHOTOS_JOB, data: {} },
  );

  const importSchedulerQueue = new Queue(PEOPLE_IMPORT_QUEUE, {
    connection: { host: redisHost, port: redisPort, maxRetriesPerRequest: null },
  });
  await importSchedulerQueue.upsertJobScheduler(
    "cleanup-expired-imports-hourly",
    { every: 60 * 60 * 1000 },
    { name: IMPORT_CLEANUP_JOB, data: {} },
  );
  await importSchedulerQueue.upsertJobScheduler(
    "sweep-stuck-imports-5m",
    { every: 5 * 60 * 1000 },
    { name: IMPORT_STUCK_SWEEP_JOB, data: {} },
  );

  const attendanceSchedulerQueue = new Queue(ATTENDANCE_MAINTENANCE_QUEUE, {
    connection: { host: redisHost, port: redisPort, maxRetriesPerRequest: null },
  });
  await attendanceSchedulerQueue.upsertJobScheduler(
    "ensure-attendance-partitions-daily",
    { every: 24 * 60 * 60 * 1000 },
    { name: ENSURE_PARTITIONS_JOB, data: {} },
  );
  await attendanceSchedulerQueue.upsertJobScheduler(
    "process-attendance-outbox-30s",
    { every: 30 * 1000 },
    { name: PROCESS_OUTBOX_JOB, data: {} },
  );

  const shutdown = async (signal: string) => {
    console.log(`[ProgressEye Worker] Received ${signal}, shutting down gracefully...`);
    await photoWorker.close();
    await importWorker.close();
    await attendanceWorker.close();
    await reportCardWorker.close();
    await cleanupQueue.close();
    await importSchedulerQueue.close();
    await attendanceSchedulerQueue.close();
    await importQueueService.onModuleDestroy();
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
