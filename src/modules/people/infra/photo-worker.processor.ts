import crypto from "node:crypto";
import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { Job, Queue, Worker } from "bullmq";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import {
  MAX_STUDENT_PHOTO_BYTES,
  S3StorageService,
} from "../../../infra/storage/s3-storage.service";
import { PhotoValidationError, processStudentPhotoBuffer } from "../domain/photo-processor";

export const PEOPLE_PHOTO_QUEUE = "people-photo-processing";
export const PROCESS_PHOTO_JOB = "process-student-photo";
export const CLEANUP_UNCONFIRMED_PHOTOS_JOB = "cleanup-unconfirmed-photos";

export interface ProcessPhotoJobPayload {
  schoolId: string;
  studentId: string;
  intentId: string;
}

@Injectable()
export class PhotoQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(PhotoQueueService.name);
  private queue: Queue | null = null;

  constructor(private readonly configService: AppConfigService) {}

  private getQueue(): Queue {
    if (!this.queue) {
      this.queue = new Queue(PEOPLE_PHOTO_QUEUE, {
        connection: {
          host: this.configService.get("REDIS_HOST"),
          port: this.configService.get("REDIS_PORT"),
          maxRetriesPerRequest: null,
        },
      });
    }
    return this.queue;
  }

  async enqueuePhotoProcessing(payload: ProcessPhotoJobPayload): Promise<void> {
    try {
      await this.getQueue().add(PROCESS_PHOTO_JOB, payload, {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to enqueue photo job for intentId=${payload.intentId}: ${err instanceof Error ? err.message : "unknown"}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}

export async function executeProcessPhotoJob(
  prisma: PrismaService,
  storage: S3StorageService,
  payload: ProcessPhotoJobPayload,
): Promise<{ status: "completed" | "failed" }> {
  const intent = await prisma.withTenant(payload.schoolId, (tx) =>
    tx.photoUploadIntent.findFirst({
      where: {
        id: payload.intentId,
        schoolId: payload.schoolId,
        studentId: payload.studentId,
      },
    }),
  );

  if (!intent || intent.status === "completed") {
    return { status: "completed" };
  }

  try {
    const { buffer, contentLength } = await storage.getObjectBuffer(intent.objectKey);
    if (contentLength > MAX_STUDENT_PHOTO_BYTES || buffer.byteLength > MAX_STUDENT_PHOTO_BYTES) {
      throw new PhotoValidationError("Uploaded object exceeds 5 MB limit.");
    }

    const processed = await processStudentPhotoBuffer(buffer);
    const variantId = crypto.randomUUID();
    const profileKey = `${payload.schoolId}/students/${payload.studentId}/profile-${variantId}.webp`;
    const thumbKey = `${payload.schoolId}/students/${payload.studentId}/thumb-${variantId}.webp`;

    await Promise.all([
      storage.putProcessedObject({
        objectKey: profileKey,
        body: processed.profileBuffer,
        contentType: processed.contentType,
      }),
      storage.putProcessedObject({
        objectKey: thumbKey,
        body: processed.thumbBuffer,
        contentType: processed.contentType,
      }),
    ]);

    await storage.deleteObject(intent.objectKey).catch(() => undefined);

    await prisma.withTenant(payload.schoolId, async (tx) => {
      await tx.student.update({
        where: { id: payload.studentId },
        data: {
          photoKey: profileKey,
          photoThumbKey: thumbKey,
          photoStatus: "ready",
        },
      });
      await tx.photoUploadIntent.update({
        where: { id: intent.id },
        data: { status: "completed" },
      });
    });

    return { status: "completed" };
  } catch {
    await storage.deleteObject(intent.objectKey).catch(() => undefined);
    await prisma.withTenant(payload.schoolId, async (tx) => {
      await tx.photoUploadIntent.update({
        where: { id: intent.id },
        data: { status: "failed" },
      });
      await tx.student.updateMany({
        where: { id: payload.studentId, schoolId: payload.schoolId, deletedAt: null },
        data: { photoStatus: "failed" },
      });
    });
    return { status: "failed" };
  }
}

export async function cleanupUnconfirmedPhotoIntents(
  prisma: PrismaService,
  storage: S3StorageService,
  now = new Date(),
): Promise<number> {
  // System cleanup reads expired intents across tenants via system-level query
  const expired = await prisma.photoUploadIntent.findMany({
    where: {
      status: "pending",
      expiresAt: { lt: now },
    },
    take: 200,
  });

  let cleaned = 0;
  for (const intent of expired) {
    await storage.deleteObject(intent.objectKey).catch(() => undefined);
    await prisma.withTenant(intent.schoolId, (tx) =>
      tx.photoUploadIntent.update({
        where: { id: intent.id },
        data: { status: "expired" },
      }),
    );
    cleaned += 1;
  }
  return cleaned;
}

export function createPhotoWorker(
  redisHost: string,
  redisPort: number,
  prisma: PrismaService,
  storage: S3StorageService,
): Worker {
  const worker = new Worker(
    PEOPLE_PHOTO_QUEUE,
    async (job: Job) => {
      if (job.name === PROCESS_PHOTO_JOB) {
        await executeProcessPhotoJob(prisma, storage, job.data as ProcessPhotoJobPayload);
      } else if (job.name === CLEANUP_UNCONFIRMED_PHOTOS_JOB) {
        await cleanupUnconfirmedPhotoIntents(prisma, storage);
      }
    },
    {
      connection: {
        host: redisHost,
        port: redisPort,
        maxRetriesPerRequest: null,
      },
    },
  );
  return worker;
}
