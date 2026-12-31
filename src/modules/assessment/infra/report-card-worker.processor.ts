import { Injectable, Logger, OnModuleDestroy } from "@nestjs/common";
import { type Job, Queue, Worker } from "bullmq";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import { S3StorageService } from "../../../infra/storage/s3-storage.service";
import type { GradingSchemeConfig } from "../domain/grading.domain";
import { detectLogoMimeType, renderReportCardHtml } from "../domain/pdf-templates";
import { GotenbergService } from "./gotenberg.service";

export const REPORT_CARD_QUEUE = "assessment-report-cards";
export const GENERATE_REPORT_CARDS_JOB = "generate-class-report-cards";

export interface GenerateReportCardsPayload {
  schoolId: string;
  jobId: string;
  examId: string;
  classId: string;
  publishVersion: number;
}

@Injectable()
export class ReportCardQueueService implements OnModuleDestroy {
  private queue: Queue | null = null;

  constructor(private readonly configService: AppConfigService) {}

  private getQueue(): Queue {
    if (!this.queue) {
      this.queue = new Queue(REPORT_CARD_QUEUE, {
        connection: {
          host: this.configService.get("REDIS_HOST"),
          port: this.configService.get("REDIS_PORT"),
          maxRetriesPerRequest: null,
        },
      });
    }
    return this.queue;
  }

  async enqueueGenerateReportCards(payload: GenerateReportCardsPayload): Promise<void> {
    await this.getQueue().add(GENERATE_REPORT_CARDS_JOB, payload, {
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: 100,
      removeOnFail: 100,
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}

export async function executeGenerateReportCardsJob(
  prisma: PrismaService,
  storage: S3StorageService,
  gotenberg: GotenbergService,
  payload: GenerateReportCardsPayload,
): Promise<{ status: "completed" | "failed"; generatedCount: number }> {
  const { schoolId, jobId, examId, classId, publishVersion } = payload;

  try {
    const context = await prisma.withTenant(schoolId, async (tx) => {
      const jobRow = await tx.reportCardJob.findFirstOrThrow({
        where: { id: jobId, schoolId },
      });
      const expectedVersion = publishVersion ?? jobRow.publishVersion;

      await tx.reportCardJob.update({
        where: { id: jobId },
        data: { status: "processing" },
      });

      const release = await tx.examClassRelease.findUnique({
        where: { schoolId_examId_classId: { schoolId, examId, classId } },
      });
      if (
        release?.status !== "published" ||
        !release.schemeSnapshotJson ||
        release.publishVersion !== expectedVersion
      ) {
        throw new Error("Class results were unpublished or republished before rendering started.");
      }

      const [school, exam, schoolClass, results, examSubjects] = await Promise.all([
        tx.school.findUniqueOrThrow({
          where: { id: schoolId },
          select: { name: true, logoObjectKey: true },
        }),
        tx.exam.findFirstOrThrow({
          where: { id: examId, schoolId, deletedAt: null },
          include: { academicYear: { select: { name: true } } },
        }),
        tx.schoolClass.findFirstOrThrow({
          where: { id: classId, schoolId, deletedAt: null },
          select: { name: true },
        }),
        tx.examStudentResult.findMany({
          where: { schoolId, examId, classId },
          include: {
            student: {
              select: { id: true, firstName: true, lastName: true, admissionNumber: true },
            },
            section: { select: { id: true, name: true } },
          },
          orderBy: { studentId: "asc" },
        }),
        tx.examSubject.findMany({
          where: {
            schoolId,
            examId,
            deletedAt: null,
            section: { classId, deletedAt: null },
          },
          include: {
            subject: { select: { name: true, code: true } },
            marks: { where: { schoolId } },
          },
          orderBy: [{ examDate: "asc" }, { startMinute: "asc" }],
        }),
      ]);

      return { expectedVersion, release, school, exam, schoolClass, results, examSubjects };
    });

    let logoDataUri: string | null = null;
    if (context.school.logoObjectKey) {
      const { buffer } = await storage.getObjectBuffer(context.school.logoObjectKey);
      const mime = detectLogoMimeType(buffer);
      if (mime) {
        logoDataUri = `data:${mime};base64,${buffer.toString("base64")}`;
      }
    }

    const schemeSnapshot = context.release.schemeSnapshotJson as unknown as GradingSchemeConfig;

    await storage.ensureBucketExists();
    let generatedCount = 0;

    for (const res of context.results) {
      const secSubjects = context.examSubjects.filter((es) => es.sectionId === res.sectionId);
      const subjectRows = secSubjects.map((es) => {
        const mark = es.marks.find((m) => m.studentId === res.studentId);
        return {
          subjectName: es.subject.name,
          subjectCode: es.subject.code,
          maxMarks: Number(es.maxMarks),
          passMarks: es.passMarks !== null ? Number(es.passMarks) : null,
          status: (mark?.status ?? "absent") as "present" | "absent" | "exempt",
          marksObtained:
            mark?.marksObtained !== null && mark?.marksObtained !== undefined
              ? Number(mark.marksObtained)
              : null,
        };
      });

      const html = renderReportCardHtml({
        schoolName: context.school.name,
        logoDataUri,
        examName: context.exam.name,
        academicYearName: context.exam.academicYear.name,
        studentName: `${res.student.firstName} ${res.student.lastName}`,
        admissionNumber: res.student.admissionNumber,
        className: context.schoolClass.name,
        sectionName: res.section.name,
        schemeName: schemeSnapshot.name,
        totalObtained: Number(res.totalObtained),
        totalMax: Number(res.totalMax),
        percentage: res.percentage !== null ? Number(res.percentage) : null,
        grade: res.grade,
        gradePoint: res.gradePoint !== null ? Number(res.gradePoint) : null,
        passed: res.passed,
        sectionRank: res.sectionRank,
        classRank: res.classRank,
        subjects: subjectRows,
      });

      const pdfBuffer = await gotenberg.renderHtmlToPdf(html);
      const objectKey = `${schoolId}/report-cards/${examId}/${res.studentId}-${jobId}.pdf`;
      await storage.putProcessedObject({
        objectKey,
        body: pdfBuffer,
        contentType: "application/pdf",
      });

      await prisma.withTenant(schoolId, async (tx) => {
        // Lock exam_class_releases row to verify publishVersion matches before activating PDF
        const lockedReleases = await tx.$queryRaw<
          Array<{ status: string; publish_version: number }>
        >`
          SELECT status, publish_version
          FROM exam_class_releases
          WHERE school_id = ${schoolId}::uuid
            AND exam_id = ${examId}::uuid
            AND class_id = ${classId}::uuid
          FOR UPDATE
        `;
        const currentRelease = lockedReleases[0];
        if (
          !currentRelease ||
          currentRelease.status !== "published" ||
          currentRelease.publish_version !== context.expectedVersion
        ) {
          throw new Error("Class results were unpublished or republished during rendering.");
        }

        await tx.reportCardPdf.upsert({
          where: { schoolId_examId_studentId: { schoolId, examId, studentId: res.studentId } },
          create: {
            schoolId,
            examId,
            classId,
            studentId: res.studentId,
            objectKey,
            isActive: true,
            invalidatedAt: null,
          },
          update: {
            classId,
            objectKey,
            isActive: true,
            generatedAt: new Date(),
            invalidatedAt: null,
          },
        });
      });

      generatedCount += 1;
    }

    await prisma.withTenant(schoolId, (tx) =>
      tx.reportCardJob.update({
        where: { id: jobId },
        data: { status: "completed", totalCount: context.results.length, generatedCount },
      }),
    );

    return { status: "completed", generatedCount };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Report card generation failed.";
    await prisma.withTenant(schoolId, (tx) =>
      tx.reportCardJob.update({
        where: { id: jobId },
        data: { status: "failed", errorMessage: message.slice(0, 500) },
      }),
    );
    return { status: "failed", generatedCount: 0 };
  }
}

export function createReportCardWorker(
  redisHost: string,
  redisPort: number,
  prisma: PrismaService,
  storage: S3StorageService,
  gotenberg: GotenbergService,
): Worker {
  const logger = new Logger("ReportCardWorker");
  return new Worker(
    REPORT_CARD_QUEUE,
    async (job: Job<GenerateReportCardsPayload>) => {
      if (job.name !== GENERATE_REPORT_CARDS_JOB) {
        return;
      }
      logger.log(`Processing report card job ${job.data.jobId} (v${job.data.publishVersion})`);
      await executeGenerateReportCardsJob(prisma, storage, gotenberg, job.data);
    },
    {
      connection: { host: redisHost, port: redisPort, maxRetriesPerRequest: null },
      concurrency: 2,
    },
  );
}
