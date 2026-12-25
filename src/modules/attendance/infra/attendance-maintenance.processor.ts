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
    const fromStr = mStart.toISOString().slice(0, 10);
    try {
      const rows = await prisma.$queryRaw<Array<{ ensure_attendance_partition: string }>>`
        SELECT ensure_attendance_partition(${fromStr}::date)
      `;
      const name = rows[0]?.ensure_attendance_partition;
      if (name) {
        created.push(name);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[AttendancePartitionJob] Failed for month ${fromStr}: ${msg}`);
      throw err;
    }
  }

  return created;
}

export async function processPendingAttendanceOutbox(
  prisma: PrismaService,
  limit = 50,
): Promise<number> {
  // schools_tenant_isolation allows progresseye_app to list active schools when app.current_school_id is unset
  const activeSchools = await prisma.school.findMany({
    where: { isActive: true, deletedAt: null },
    select: { id: true },
  });

  let processedCount = 0;
  for (const school of activeSchools) {
    if (processedCount >= limit) break;
    const remaining = limit - processedCount;

    await prisma.withTenant(school.id, async (tx) => {
      const pending = await tx.outboxEvent.findMany({
        where: {
          schoolId: school.id,
          eventType: {
            in: ["ATTENDANCE.STUDENT_ABSENT", "ATTENDANCE.STUDENT_ABSENCE_CORRECTED"],
          },
          status: "PENDING",
        },
        orderBy: { createdAt: "asc" },
        take: remaining,
        select: { id: true, retryCount: true },
      });

      for (const evt of pending) {
        try {
          // Phase 16 stubbed provider dispatch (real SMS/WhatsApp provider wired in Phase 19)
          await tx.outboxEvent.updateMany({
            where: { id: evt.id, schoolId: school.id, status: "PENDING" },
            data: { status: "PROCESSED", processedAt: new Date(), error: null },
          });
          processedCount += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message.slice(0, 200) : "Outbox processing failed";
          await tx.outboxEvent.updateMany({
            where: { id: evt.id, schoolId: school.id },
            data: { retryCount: evt.retryCount + 1, error: msg },
          });
        }
      }
    });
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
