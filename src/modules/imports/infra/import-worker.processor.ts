import { Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { type Job, Queue, Worker } from "bullmq";
import { AppConfigService } from "../../../config/config.service";
import type { PrismaService } from "../../../infra/prisma/prisma.service";
import type { S3StorageService } from "../../../infra/storage/s3-storage.service";

export const PEOPLE_IMPORT_QUEUE = "people-import";
export const IMPORT_DRY_RUN_JOB = "import-dry-run";
export const IMPORT_COMMIT_JOB = "import-commit";
export const IMPORT_CLEANUP_JOB = "import-cleanup";
export const IMPORT_STUCK_SWEEP_JOB = "import-stuck-sweep";
export const IMPORT_WORKER_CONCURRENCY = 2;
export const IMPORT_JOB_TIMEOUT_MS = 120_000;

export interface ImportJobQueuePayload {
  importJobId: string;
  schoolId: string;
}

export interface ImportJobExecutor {
  processDryRun(importJobId: string, schoolId: string): Promise<void>;
  processCommit(importJobId: string, schoolId: string): Promise<void>;
  cleanupExpiredImports(): Promise<{ sourcesDeleted: number; reportsDeleted: number }>;
  sweepStuckJobs(): Promise<number>;
}

@Injectable()
export class ImportQueueService implements OnModuleDestroy {
  private queue: Queue | null = null;

  constructor(private readonly config: AppConfigService) {}

  private getQueue(): Queue {
    if (!this.queue) {
      this.queue = new Queue(PEOPLE_IMPORT_QUEUE, {
        connection: {
          host: this.config.get("REDIS_HOST"),
          port: this.config.get("REDIS_PORT"),
          maxRetriesPerRequest: null,
        },
      });
    }
    return this.queue;
  }

  async enqueueDryRun(importJobId: string, schoolId: string): Promise<void> {
    await this.getQueue().add(
      IMPORT_DRY_RUN_JOB,
      { importJobId, schoolId } satisfies ImportJobQueuePayload,
      {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 200,
        removeOnFail: 200,
      },
    );
  }

  async enqueueCommit(importJobId: string, schoolId: string): Promise<void> {
    await this.getQueue().add(
      IMPORT_COMMIT_JOB,
      { importJobId, schoolId } satisfies ImportJobQueuePayload,
      {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 200,
        removeOnFail: 200,
      },
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}

export function runWithJobTimeout<T>(
  promise: Promise<T>,
  timeoutMs = IMPORT_JOB_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Import worker job exceeded ${timeoutMs}ms timeout.`));
    }, timeoutMs);
    promise.then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function createImportWorker(
  redisHost: string,
  redisPort: number,
  executor: ImportJobExecutor,
  _prisma?: PrismaService,
  _storage?: S3StorageService,
): Worker {
  const logger = new Logger("ImportWorker");

  const worker = new Worker(
    PEOPLE_IMPORT_QUEUE,
    async (job: Job<ImportJobQueuePayload>) => {
      if (job.name === IMPORT_DRY_RUN_JOB) {
        const { importJobId, schoolId } = job.data;
        await runWithJobTimeout(executor.processDryRun(importJobId, schoolId));
        return;
      }
      if (job.name === IMPORT_COMMIT_JOB) {
        const { importJobId, schoolId } = job.data;
        await runWithJobTimeout(executor.processCommit(importJobId, schoolId));
        return;
      }
      if (job.name === IMPORT_CLEANUP_JOB) {
        await executor.cleanupExpiredImports();
        return;
      }
      if (job.name === IMPORT_STUCK_SWEEP_JOB) {
        await executor.sweepStuckJobs();
      }
    },
    {
      connection: {
        host: redisHost,
        port: redisPort,
        maxRetriesPerRequest: null,
      },
      concurrency: IMPORT_WORKER_CONCURRENCY,
      lockDuration: IMPORT_JOB_TIMEOUT_MS,
    },
  );

  worker.on("failed", (job, err) => {
    logger.error(
      `Import worker job failed (name=${job?.name ?? "unknown"}, id=${job?.id ?? "unknown"}): ${err.message}`,
    );
  });

  return worker;
}
