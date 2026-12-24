import { Worker } from "bullmq";
import type { PrismaService } from "../../../infra/prisma/prisma.service";

export const ATTENDANCE_MAINTENANCE_QUEUE = "attendance-maintenance";
export const ENSURE_PARTITIONS_JOB = "ensure-attendance-partitions";
export const PROCESS_OUTBOX_JOB = "process-attendance-outbox";

export async function ensureAttendancePartitions(
  prisma: PrismaService,
  baseDate: Date = new Date(),
  monthsAhead = 3,
): Promise<string[]> {
  const created: string[] = [];
  const startYear = baseDate.getUTCFullYear();
  const startMonth = baseDate.getUTCMonth();

  for (let offset = 0; offset <= monthsAhead; offset += 1) {
    const mStart = new Date(Date.UTC(startYear, startMonth + offset, 1));
    const mEnd = new Date(Date.UTC(startYear, startMonth + offset + 1, 1));
    const yyyy = mStart.getUTCFullYear();
    const mm = String(mStart.getUTCMonth() + 1).padStart(2, "0");
    const partitionName = `attendance_records_${yyyy}_${mm}`;
    const fromStr = mStart.toISOString().slice(0, 10);
    const toStr = mEnd.toISOString().slice(0, 10);

    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS "${partitionName}" PARTITION OF "attendance_records" FOR VALUES FROM ('${fromStr}') TO ('${toStr}')`,
    );
    created.push(partitionName);
  }

  return created;
}

export async function processPendingAttendanceOutbox(
  prisma: PrismaService,
  limit = 50,
): Promise<number> {
  const pending = await prisma.outboxEvent.findMany({
    where: {
      eventType: "ATTENDANCE.STUDENT_ABSENT",
      status: "PENDING",
    },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: { id: true, schoolId: true, retryCount: true },
  });

  let processedCount = 0;
  for (const evt of pending) {
    try {
      // Phase 16 stubbed provider dispatch (real SMS/WhatsApp provider wired in Phase 19)
      await prisma.withTenant(evt.schoolId, async (tx) => {
        await tx.outboxEvent.updateMany({
          where: { id: evt.id, schoolId: evt.schoolId, status: "PENDING" },
          data: { status: "PROCESSED", processedAt: new Date(), error: null },
        });
      });
      processedCount += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 200) : "Outbox processing failed";
      await prisma.withTenant(evt.schoolId, async (tx) => {
        await tx.outboxEvent.updateMany({
          where: { id: evt.id, schoolId: evt.schoolId },
          data: { retryCount: evt.retryCount + 1, error: msg },
        });
      });
    }
  }

  return processedCount;
}

export function createAttendanceMaintenanceWorker(
  redisHost: string,
  redisPort: number,
  prisma: PrismaService,
): Worker {
  return new Worker(
    ATTENDANCE_MAINTENANCE_QUEUE,
    async (job) => {
      if (job.name === ENSURE_PARTITIONS_JOB) {
        return ensureAttendancePartitions(prisma);
      }
      if (job.name === PROCESS_OUTBOX_JOB) {
        return processPendingAttendanceOutbox(prisma);
      }
      return null;
    },
    {
      connection: { host: redisHost, port: redisPort },
      concurrency: 1,
    },
  );
}
