import crypto from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { type ImportJob, Prisma } from "@prisma/client";
import { ErrorCode } from "../../../common/errors/error-codes.enum";
import { AppConfigService } from "../../../config/config.service";
import { PrismaService } from "../../../infra/prisma/prisma.service";
import {
  IMPORT_REPORT_READ_TTL_SECONDS,
  MAX_IMPORT_FILE_BYTES,
  S3StorageService,
} from "../../../infra/storage/s3-storage.service";
import {
  buildErrorReportCsv,
  generateTemplateBuffer,
  type ImportDateFormat,
  type ImportEntityType,
  type ImportFormat,
  type ImportRowError,
  maskPersonName,
  normalizeClassSectionKey,
  normalizePhoneNumber,
  parseImportBuffer,
  parseImportDate,
} from "../domain/import-parser";
import type {
  CommitImportJobDto,
  CreateImportJobDto,
  CreateImportUploadUrlDto,
  ImportErrorReportUrlResponseDto,
  ImportJobListResponseDto,
  ImportJobResponseDto,
  ImportUploadPostResponseDto,
  MatchedGuardianPreviewDto,
} from "../http/dto/imports.dto";
import { ImportQueueService } from "../infra/import-worker.processor";

const ENTITY_PERMISSION: Record<ImportEntityType, string> = {
  students: "people.student.write",
  staff: "people.staff.write",
  subjects: "academic.class.write",
};

const VALID_GENDERS = new Set(["male", "female", "other"]);
const VALID_STUDENT_STATUSES = new Set([
  "applied",
  "active",
  "transferred",
  "graduated",
  "withdrawn",
]);
const VALID_RELATIONSHIPS = new Set(["mother", "father", "guardian", "other"]);
const VALID_EMPLOYMENT_TYPES = new Set(["full_time", "part_time", "contract", "visiting"]);
const REPORT_RETENTION_DAYS = 7;
const SOURCE_MAX_AGE_HOURS = 24;
const STUCK_JOB_MINUTES = 10;

interface NormalizedStudentRow {
  rowNumber: number;
  admissionNumber: string | null;
  firstName: string;
  lastName: string;
  dateOfBirthIso: string;
  gender: string;
  status: string;
  sectionId: string;
  rollNumber: number | null;
  importHmac: string | null;
  guardianFirstName: string;
  guardianLastName: string;
  guardianPhone: string;
  guardianRelationship: string;
  guardianEmail: string | null;
  guardianAddress: string | null;
  guardian2FirstName: string | null;
  guardian2LastName: string | null;
  guardian2Phone: string | null;
  guardian2Relationship: string | null;
  guardian2Email: string | null;
  skipDuplicate: boolean;
}

interface NormalizedStaffRow {
  rowNumber: number;
  firstName: string;
  lastName: string;
  designation: string;
  department: string | null;
  employeeCode: string | null;
  employmentType: string;
  joiningDateIso: string | null;
  qualifications: Array<{ degree: string }>;
  skipDuplicate: boolean;
}

interface NormalizedSubjectRow {
  rowNumber: number;
  code: string;
  name: string;
  isElective: boolean;
  skipDuplicate: boolean;
}

function splitPersonName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.normalize("NFC").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "", lastName: "" };
  if (parts.length === 1) return { firstName: parts[0] ?? "", lastName: "-" };
  return {
    firstName: parts.slice(0, -1).join(" "),
    lastName: parts[parts.length - 1] ?? "-",
  };
}

function normalizeEmail(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).normalize("NFC").trim().toLowerCase();
  if (!s) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || s.length > 254) {
    return null;
  }
  return s;
}

function formatAdmissionNumber(year: number, seq: bigint | number): string {
  return `${year}/${String(seq).padStart(4, "0")}`;
}

@Injectable()
export class ImportsService {
  private readonly logger = new Logger(ImportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: S3StorageService,
    private readonly queue: ImportQueueService,
    private readonly config: AppConfigService,
  ) {}

  private assertEntityPermission(
    actorPermissions: readonly string[],
    entityType: ImportEntityType,
  ): void {
    const required = ENTITY_PERMISSION[entityType];
    if (!actorPermissions.includes(required)) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message: `Missing permission ${required} for ${entityType} import.`,
      });
    }
  }

  private getPermittedEntities(actorPermissions: readonly string[]): ImportEntityType[] {
    return (Object.keys(ENTITY_PERMISSION) as ImportEntityType[]).filter((entity) =>
      actorPermissions.includes(ENTITY_PERMISSION[entity]),
    );
  }

  private computeStudentImportHmac(params: {
    schoolId: string;
    firstName: string;
    lastName: string;
    dateOfBirthIso: string;
    guardianPhone: string;
  }): string {
    const secret = this.config.get("IMPORT_FINGERPRINT_SECRET");
    const payload = [
      params.schoolId,
      params.firstName.normalize("NFC").trim().toLowerCase(),
      params.lastName.normalize("NFC").trim().toLowerCase(),
      params.dateOfBirthIso,
      params.guardianPhone,
    ].join("|");
    return crypto.createHmac("sha256", secret).update(payload).digest("hex");
  }

  private toDto(job: ImportJob): ImportJobResponseDto {
    return {
      id: job.id,
      entityType: job.entityType,
      academicYearId: job.academicYearId,
      format: job.format,
      dateFormat: job.dateFormat,
      status: job.status,
      totalRows: job.totalRows,
      processedRows: job.processedRows,
      validRows: job.validRows,
      createdCount: job.createdCount,
      skippedCount: job.skippedCount,
      errorCount: job.errorCount,
      matchedGuardians: (job.matchedGuardians as unknown as MatchedGuardianPreviewDto[]) ?? [],
      previewRows: (job.previewRows as unknown as Array<Record<string, unknown>>) ?? [],
      errorSummary: (job.errorSummary as unknown as ImportRowError[]) ?? [],
      hasErrorReport: Boolean(job.errorReportKey && !job.reportDeletedAt),
      errorMessage: job.errorMessage,
      createdAt: job.createdAt.toISOString(),
      completedAt: job.completedAt ? job.completedAt.toISOString() : null,
    };
  }

  async getTemplate(
    actorPermissions: readonly string[],
    entityType: ImportEntityType,
    format: ImportFormat,
  ): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
    this.assertEntityPermission(actorPermissions, entityType);
    const buffer = await generateTemplateBuffer(entityType, format);
    const contentType =
      format === "csv"
        ? "text/csv; charset=utf-8"
        : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    return {
      buffer,
      contentType,
      filename: `${entityType}-import-template.${format}`,
    };
  }

  async createUploadUrl(
    schoolId: string,
    actorPermissions: readonly string[],
    dto: CreateImportUploadUrlDto,
  ): Promise<ImportUploadPostResponseDto> {
    this.assertEntityPermission(actorPermissions, dto.entityType);

    const expectedMime =
      dto.format === "csv"
        ? ["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"]
        : ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];

    if (!expectedMime.includes(dto.contentType)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `Unsupported contentType for ${dto.format} upload.`,
      });
    }

    const lowerName = dto.fileName.toLowerCase();
    if (dto.format === "xlsx" && !lowerName.endsWith(".xlsx")) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Only .xlsx Excel workbooks are permitted (no .xlsm, .xlsb, or .xls).",
      });
    }
    if (dto.format === "csv" && !lowerName.endsWith(".csv")) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "Only .csv files are permitted for CSV imports.",
      });
    }

    await this.storage.ensureBucketExists();
    const jobId = crypto.randomUUID();
    const objectKey = `imports/${schoolId}/${jobId}/source.${dto.format}`;
    const presigned = await this.storage.createPresignedImportPost({
      objectKey,
      contentType: dto.contentType,
      maxSizeBytes: MAX_IMPORT_FILE_BYTES,
    });

    return {
      jobId,
      objectKey,
      url: presigned.url,
      fields: presigned.fields,
      maxSizeBytes: presigned.maxSizeBytes,
      expiresInSeconds: presigned.expiresInSeconds,
    };
  }

  async createJob(
    schoolId: string,
    actorUserId: string,
    actorPermissions: readonly string[],
    dto: CreateImportJobDto,
  ): Promise<ImportJobResponseDto> {
    this.assertEntityPermission(actorPermissions, dto.entityType);

    const expectedPrefix = `imports/${schoolId}/`;
    if (!dto.objectKey.startsWith(expectedPrefix) || dto.objectKey.includes("..")) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: "Import object key does not belong to this school.",
      });
    }

    if (dto.entityType === "students" && !dto.academicYearId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: "academicYearId is required for student imports.",
      });
    }

    const created = await this.prisma.withTenant(schoolId, async (tx) => {
      if (dto.entityType === "students" && dto.academicYearId) {
        const year = await tx.academicYear.findFirst({
          where: { id: dto.academicYearId, schoolId, deletedAt: null },
          select: { id: true },
        });
        if (!year) {
          throw new BadRequestException({
            code: ErrorCode.BAD_REQUEST,
            message: "Academic year not found in this school.",
          });
        }
      }

      try {
        const job = await tx.importJob.create({
          data: {
            schoolId,
            createdByUserId: actorUserId,
            entityType: dto.entityType,
            academicYearId: dto.academicYearId ?? null,
            format: dto.format,
            dateFormat: dto.dateFormat,
            objectKey: dto.objectKey,
            fileHash: dto.fileHash.toLowerCase(),
            fileSizeBytes: dto.fileSizeBytes,
            columnMapping: (dto.columnMapping ?? Prisma.JsonNull) as Prisma.InputJsonValue,
            status: "pending_dry_run",
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: actorUserId,
            action: "IMPORT_JOB_CREATED",
            resource: "IMPORT_JOB",
            resourceId: job.id,
            payload: {
              importEntityType: dto.entityType,
              format: dto.format,
              fileHash: job.fileHash,
              fileSizeBytes: job.fileSizeBytes,
            },
          },
        });

        return job;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `Another ${dto.entityType} import is already active for this school.`,
          });
        }
        throw err;
      }
    });

    await this.queue.enqueueDryRun(created.id, schoolId);
    this.logger.log(`Import dry-run enqueued jobId=${created.id} entityType=${created.entityType}`);

    return this.toDto(created);
  }

  async listJobs(
    schoolId: string,
    actorPermissions: readonly string[],
  ): Promise<ImportJobListResponseDto> {
    const permitted = this.getPermittedEntities(actorPermissions);
    if (permitted.length === 0) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN_INSUFFICIENT_PERMISSIONS,
        message: "Insufficient permissions to view import jobs.",
      });
    }

    return this.prisma.withTenant(schoolId, async (tx) => {
      const items = await tx.importJob.findMany({
        where: {
          schoolId,
          entityType: { in: permitted },
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
      return {
        items: items.map((j) => this.toDto(j)),
        total: items.length,
      };
    });
  }

  async getJob(
    schoolId: string,
    actorPermissions: readonly string[],
    jobId: string,
  ): Promise<ImportJobResponseDto> {
    return this.prisma.withTenant(schoolId, async (tx) => {
      const job = await tx.importJob.findFirst({
        where: { id: jobId, schoolId },
      });
      if (!job) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Import job not found.",
        });
      }
      this.assertEntityPermission(actorPermissions, job.entityType as ImportEntityType);
      return this.toDto(job);
    });
  }

  async commitJob(
    schoolId: string,
    actorUserId: string,
    actorPermissions: readonly string[],
    jobId: string,
    dto: CommitImportJobDto,
  ): Promise<ImportJobResponseDto> {
    const updated = await this.prisma.withTenant(schoolId, async (tx) => {
      const job = await tx.importJob.findFirst({
        where: { id: jobId, schoolId },
      });
      if (!job) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Import job not found.",
        });
      }

      this.assertEntityPermission(actorPermissions, job.entityType as ImportEntityType);

      if (job.status !== "dry_run_ready") {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Import job is not in dry_run_ready state.",
        });
      }
      if (job.errorCount > 0 && !dto.confirmWithErrors) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message:
            "This file contains validation errors. Confirm with confirmWithErrors=true to commit valid rows only.",
        });
      }
      if (job.validRows === 0) {
        throw new BadRequestException({
          code: ErrorCode.BAD_REQUEST,
          message: "No valid rows to commit.",
        });
      }
      if (job.sourceDeletedAt) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: "Source file has already been purged; upload the file again.",
        });
      }

      try {
        const res = await tx.importJob.updateMany({
          where: { id: job.id, schoolId, status: "dry_run_ready" },
          data: { status: "committing", startedAt: new Date(), processedRows: 0 },
        });
        if (res.count === 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: "Import job state changed concurrently.",
          });
        }
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `Another ${job.entityType} import is currently running for this school.`,
          });
        }
        throw err;
      }

      await tx.auditLog.create({
        data: {
          schoolId,
          userId: actorUserId,
          action: "IMPORT_COMMIT_STARTED",
          resource: "IMPORT_JOB",
          resourceId: job.id,
          payload: {
            importEntityType: job.entityType,
            validRows: job.validRows,
            errorCount: job.errorCount,
          },
        },
      });

      return tx.importJob.findFirstOrThrow({ where: { id: job.id, schoolId } });
    });

    await this.queue.enqueueCommit(updated.id, schoolId);
    return this.toDto(updated);
  }

  async getErrorReportUrl(
    schoolId: string,
    actorPermissions: readonly string[],
    jobId: string,
  ): Promise<ImportErrorReportUrlResponseDto> {
    const job = await this.prisma.withTenant(schoolId, async (tx) => {
      const found = await tx.importJob.findFirst({
        where: { id: jobId, schoolId },
      });
      if (!found) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: "Import job not found.",
        });
      }
      this.assertEntityPermission(actorPermissions, found.entityType as ImportEntityType);
      return found;
    });

    if (!job.errorReportKey || job.reportDeletedAt) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: "Error report is not available for this import job.",
      });
    }

    const signedUrl = await this.storage.getSignedImportReportReadUrl(
      job.errorReportKey,
      `import-errors-${job.entityType}.csv`,
    );
    return {
      signedUrl,
      expiresInSeconds: IMPORT_REPORT_READ_TTL_SECONDS,
    };
  }

  // ---------------------------------------------------------------------------
  // Worker-only methods (parsing, dry run, commit, cleanup, stuck-job sweep)
  // ---------------------------------------------------------------------------

  private async verifyAndLoadSourceBuffer(job: ImportJob): Promise<Buffer> {
    const expectedPrefix = `imports/${job.schoolId}/`;
    if (!job.objectKey.startsWith(expectedPrefix)) {
      throw new Error("Object key outside tenant prefix.");
    }

    const head = await this.storage.headObject(job.objectKey);
    if (head.contentLength <= 0 || head.contentLength > MAX_IMPORT_FILE_BYTES) {
      throw new Error(`Stored object size (${head.contentLength}) violates limit.`);
    }

    const allowedTypes =
      job.format === "csv"
        ? ["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"]
        : [
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "application/octet-stream",
          ];
    if (
      head.contentType &&
      !allowedTypes.some((t) => head.contentType?.toLowerCase().startsWith(t))
    ) {
      throw new Error(
        `Stored object contentType (${head.contentType}) does not match ${job.format}.`,
      );
    }

    const { buffer, contentLength } = await this.storage.getObjectBuffer(job.objectKey);
    if (contentLength > MAX_IMPORT_FILE_BYTES || buffer.byteLength > MAX_IMPORT_FILE_BYTES) {
      throw new Error("Downloaded object exceeds 10 MB limit.");
    }

    const actualHash = crypto.createHash("sha256").update(buffer).digest("hex");
    if (actualHash !== job.fileHash.toLowerCase()) {
      throw new Error("Stored object SHA-256 hash does not match registered fileHash.");
    }

    return buffer;
  }

  private mapRowValues(
    headers: string[],
    values: unknown[],
    columnMapping: Record<string, string> | null,
  ): Record<string, unknown> {
    const record: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i += 1) {
      const rawHeader = headers[i]?.trim();
      if (!rawHeader) continue;
      const normalizedHeader = rawHeader.toLowerCase().replace(/\s+/g, "_");
      const targetKey =
        (columnMapping && (columnMapping[rawHeader] ?? columnMapping[normalizedHeader])) ||
        normalizedHeader;
      if (i < values.length) {
        record[targetKey] = values[i];
      }
    }
    return record;
  }

  private async validateStudentRows(
    tx: Prisma.TransactionClient,
    job: ImportJob,
    mappedRows: Array<{ rowNumber: number; data: Record<string, unknown> }>,
  ): Promise<{
    valid: NormalizedStudentRow[];
    errors: ImportRowError[];
    matchedGuardians: MatchedGuardianPreviewDto[];
    previewRows: Array<Record<string, unknown>>;
    skippedCount: number;
  }> {
    const errors: ImportRowError[] = [];
    const valid: NormalizedStudentRow[] = [];
    const previewRows: Array<Record<string, unknown>> = [];
    let skippedCount = 0;

    if (!job.academicYearId) {
      errors.push({
        rowNumber: 1,
        field: "academicYearId",
        code: "MISSING_ACADEMIC_YEAR",
        message: "Academic year is required for student imports.",
      });
      return { valid, errors, matchedGuardians: [], previewRows, skippedCount };
    }

    const [sections, existingStudents, existingGuardians, existingEnrollments] = await Promise.all([
      tx.section.findMany({
        where: { schoolId: job.schoolId, academicYearId: job.academicYearId, deletedAt: null },
        include: { schoolClass: { select: { name: true } } },
      }),
      tx.student.findMany({
        where: { schoolId: job.schoolId, deletedAt: null },
        select: { id: true, admissionNumber: true, importHmac: true },
      }),
      tx.guardian.findMany({
        where: { schoolId: job.schoolId, deletedAt: null },
        select: { id: true, firstName: true, lastName: true, phone: true },
      }),
      tx.enrollment.findMany({
        where: {
          schoolId: job.schoolId,
          academicYearId: job.academicYearId,
          deletedAt: null,
          rollNumber: { not: null },
        },
        select: { sectionId: true, rollNumber: true },
      }),
    ]);

    const sectionMap = new Map<string, { id: string; label: string }>();
    for (const s of sections) {
      sectionMap.set(normalizeClassSectionKey(s.schoolClass.name, s.name), {
        id: s.id,
        label: `${s.schoolClass.name}-${s.name}`,
      });
    }

    const existingAdmSet = new Set(existingStudents.map((s) => s.admissionNumber));
    const existingHmacSet = new Set(
      existingStudents.map((s) => s.importHmac).filter((x): x is string => Boolean(x)),
    );
    const seenAdmInFile = new Set<string>();
    const seenHmacInFile = new Set<string>();

    const existingRollSet = new Set(
      existingEnrollments
        .filter((e) => e.rollNumber !== null)
        .map((e) => `${e.sectionId}::${e.rollNumber}`),
    );
    const seenRollInFile = new Set<string>();

    const guardianByPhoneName = new Map<
      string,
      { id: string; firstName: string; lastName: string; phone: string }
    >();
    const guardianPhonesMap = new Map<string, Set<string>>();
    for (const g of existingGuardians) {
      const normPhone = normalizePhoneNumber(g.phone) ?? g.phone.trim();
      const fullNameKey = `${g.firstName} ${g.lastName}`.normalize("NFC").trim().toLowerCase();
      guardianByPhoneName.set(`${normPhone}::${fullNameKey}`, g);
      const set = guardianPhonesMap.get(normPhone) ?? new Set<string>();
      set.add(fullNameKey);
      guardianPhonesMap.set(normPhone, set);
    }

    const matchedGuardianBuckets = new Map<
      string,
      { maskedName: string; phoneLast4: string; rowNumbers: number[] }
    >();

    for (const { rowNumber, data } of mappedRows) {
      const rowErrors: ImportRowError[] = [];
      const addErr = (field: string, code: string, message: string) => {
        rowErrors.push({ rowNumber, field, code, message });
      };

      const firstName = String(data.first_name ?? "")
        .normalize("NFC")
        .trim();
      const lastName = String(data.last_name ?? "")
        .normalize("NFC")
        .trim();
      if (!firstName) addErr("first_name", "REQUIRED", "Student first_name is required.");
      if (!lastName) addErr("last_name", "REQUIRED", "Student last_name is required.");

      const dobParsed = parseImportDate(data.date_of_birth, job.dateFormat as ImportDateFormat);
      if (!dobParsed.ok) {
        addErr("date_of_birth", "INVALID_DATE", dobParsed.message);
      }

      const gender = String(data.gender ?? "")
        .trim()
        .toLowerCase();
      if (!VALID_GENDERS.has(gender)) {
        addErr("gender", "INVALID_ENUM", "gender must be male, female, or other.");
      }

      const statusRaw = String(data.status ?? "")
        .trim()
        .toLowerCase();
      const status = statusRaw || "active";
      if (!VALID_STUDENT_STATUSES.has(status)) {
        addErr(
          "status",
          "INVALID_ENUM",
          "status must be applied, active, transferred, graduated, or withdrawn.",
        );
      }

      let className = String(data.class_name ?? "")
        .normalize("NFC")
        .trim();
      let sectionName = String(data.section_name ?? "")
        .normalize("NFC")
        .trim();
      if (className && !sectionName && className.includes("-")) {
        const dashIdx = className.lastIndexOf("-");
        sectionName = className.slice(dashIdx + 1).trim();
        className = className.slice(0, dashIdx).trim();
      }
      const sectionEntry =
        className && sectionName
          ? sectionMap.get(normalizeClassSectionKey(className, sectionName))
          : undefined;
      if (!sectionEntry) {
        addErr(
          "section_name",
          "UNKNOWN_STRUCTURE",
          "Class and section do not match an existing section in the selected academic year.",
        );
      }

      let rollNumber: number | null = null;
      const rollRaw = String(data.roll_number ?? "").trim();
      if (rollRaw) {
        if (!/^\d+$/.test(rollRaw) || Number(rollRaw) <= 0) {
          addErr("roll_number", "INVALID_NUMBER", "roll_number must be a positive integer.");
        } else {
          rollNumber = Number(rollRaw);
        }
      }

      const admRaw = String(data.admission_number ?? "")
        .normalize("NFC")
        .trim();
      const admissionNumber = admRaw || null;
      if (admissionNumber && admissionNumber.length > 40) {
        addErr("admission_number", "TOO_LONG", "admission_number must be at most 40 characters.");
      }

      const guardianFullName = String(data.guardian_name ?? "")
        .normalize("NFC")
        .trim();
      const { firstName: gFirst, lastName: gLast } = splitPersonName(guardianFullName);
      if (!guardianFullName) {
        addErr("guardian_name", "REQUIRED", "guardian_name is required.");
      }

      const guardianPhone = normalizePhoneNumber(data.guardian_phone);
      if (!guardianPhone) {
        addErr("guardian_phone", "INVALID_PHONE", "guardian_phone is missing or invalid.");
      }

      const guardianRel = String(data.guardian_relationship ?? "")
        .trim()
        .toLowerCase();
      if (!VALID_RELATIONSHIPS.has(guardianRel)) {
        addErr(
          "guardian_relationship",
          "INVALID_ENUM",
          "guardian_relationship must be mother, father, guardian, or other.",
        );
      }

      const guardianEmailRaw = String(data.guardian_email ?? "").trim();
      const guardianEmail = guardianEmailRaw ? normalizeEmail(guardianEmailRaw) : null;
      if (guardianEmailRaw && !guardianEmail) {
        addErr("guardian_email", "INVALID_EMAIL", "guardian_email is not a valid email.");
      }

      const guardianAddress =
        String(data.guardian_address ?? "")
          .normalize("NFC")
          .trim() || null;

      // Optional guardian 2
      const g2Name = String(data.guardian2_name ?? "")
        .normalize("NFC")
        .trim();
      const g2PhoneRaw = String(data.guardian2_phone ?? "").trim();
      const g2Rel = String(data.guardian2_relationship ?? "")
        .trim()
        .toLowerCase();
      const g2EmailRaw = String(data.guardian2_email ?? "").trim();
      let g2First: string | null = null;
      let g2Last: string | null = null;
      let g2Phone: string | null = null;
      let g2Email: string | null = null;

      if (g2Name || g2PhoneRaw || g2Rel || g2EmailRaw) {
        if (!g2Name) addErr("guardian2_name", "REQUIRED", "guardian2_name is required.");
        g2Phone = normalizePhoneNumber(g2PhoneRaw);
        if (!g2Phone) addErr("guardian2_phone", "INVALID_PHONE", "guardian2_phone is invalid.");
        if (!VALID_RELATIONSHIPS.has(g2Rel)) {
          addErr(
            "guardian2_relationship",
            "INVALID_ENUM",
            "guardian2_relationship must be mother, father, guardian, or other.",
          );
        }
        if (g2EmailRaw) {
          g2Email = normalizeEmail(g2EmailRaw);
          if (!g2Email) addErr("guardian2_email", "INVALID_EMAIL", "guardian2_email is invalid.");
        }
        const split2 = splitPersonName(g2Name);
        g2First = split2.firstName;
        g2Last = split2.lastName;
      }

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
        continue;
      }

      const importHmac = this.computeStudentImportHmac({
        schoolId: job.schoolId,
        firstName,
        lastName,
        dateOfBirthIso: (dobParsed as { ok: true; isoDate: string }).isoDate,
        guardianPhone: guardianPhone!,
      });

      let skipDuplicate = false;
      if (admissionNumber) {
        if (existingAdmSet.has(admissionNumber) || seenAdmInFile.has(admissionNumber)) {
          skipDuplicate = true;
        } else {
          seenAdmInFile.add(admissionNumber);
        }
      } else if (existingHmacSet.has(importHmac) || seenHmacInFile.has(importHmac)) {
        skipDuplicate = true;
      } else {
        seenHmacInFile.add(importHmac);
      }

      if (skipDuplicate) {
        skippedCount += 1;
      } else if (sectionEntry && rollNumber !== null) {
        const rollKey = `${sectionEntry.id}::${rollNumber}`;
        if (existingRollSet.has(rollKey) || seenRollInFile.has(rollKey)) {
          addErr(
            "roll_number",
            "DUPLICATE_ROLL_NUMBER",
            "roll_number already exists in this section.",
          );
          errors.push(...rowErrors);
          continue;
        }
        seenRollInFile.add(rollKey);
      }

      // Track matched existing guardians for confirmation preview (masked, never full PII)
      if (!skipDuplicate && guardianPhone) {
        const gFullKey = `${gFirst} ${gLast}`.normalize("NFC").trim().toLowerCase();
        const exactExisting = guardianByPhoneName.get(`${guardianPhone}::${gFullKey}`);
        if (exactExisting) {
          const bucketKey = exactExisting.id;
          const bucket = matchedGuardianBuckets.get(bucketKey) ?? {
            maskedName: maskPersonName(exactExisting.firstName, exactExisting.lastName),
            phoneLast4: guardianPhone.slice(-4),
            rowNumbers: [],
          };
          bucket.rowNumbers.push(rowNumber);
          matchedGuardianBuckets.set(bucketKey, bucket);
        } else {
          const otherNames = guardianPhonesMap.get(guardianPhone);
          if (otherNames && otherNames.size > 0) {
            addErr(
              "guardian_phone",
              "GUARDIAN_PHONE_CONFLICT",
              "guardian_phone belongs to a different guardian name in this school.",
            );
            errors.push(...rowErrors);
            continue;
          }
        }
      }

      valid.push({
        rowNumber,
        admissionNumber,
        firstName,
        lastName,
        dateOfBirthIso: (dobParsed as { ok: true; isoDate: string }).isoDate,
        gender,
        status,
        sectionId: sectionEntry!.id,
        rollNumber,
        importHmac,
        guardianFirstName: gFirst,
        guardianLastName: gLast,
        guardianPhone: guardianPhone!,
        guardianRelationship: guardianRel,
        guardianEmail,
        guardianAddress,
        guardian2FirstName: g2First,
        guardian2LastName: g2Last,
        guardian2Phone: g2Phone,
        guardian2Relationship: g2Rel || null,
        guardian2Email: g2Email,
        skipDuplicate,
      });

      if (previewRows.length < 20) {
        previewRows.push({
          rowNumber,
          name: `${firstName} ${lastName}`,
          section: sectionEntry!.label,
          admissionNumber: admissionNumber ?? "(Auto)",
          status: skipDuplicate ? "duplicate_skip" : "ready",
        });
      }
    }

    return {
      valid,
      errors,
      matchedGuardians: Array.from(matchedGuardianBuckets.values()),
      previewRows,
      skippedCount,
    };
  }

  private async validateStaffRows(
    tx: Prisma.TransactionClient,
    job: ImportJob,
    mappedRows: Array<{ rowNumber: number; data: Record<string, unknown> }>,
  ): Promise<{
    valid: NormalizedStaffRow[];
    errors: ImportRowError[];
    previewRows: Array<Record<string, unknown>>;
    skippedCount: number;
  }> {
    const errors: ImportRowError[] = [];
    const valid: NormalizedStaffRow[] = [];
    const previewRows: Array<Record<string, unknown>> = [];
    let skippedCount = 0;

    const existingStaff = await tx.staffProfile.findMany({
      where: { schoolId: job.schoolId, deletedAt: null },
      select: { firstName: true, lastName: true, designation: true, employeeCode: true },
    });
    const existingNameDesig = new Set(
      existingStaff.map(
        (s) =>
          `${s.firstName.trim().toLowerCase()}::${s.lastName.trim().toLowerCase()}::${s.designation.trim().toLowerCase()}`,
      ),
    );
    const existingCodes = new Set(
      existingStaff.map((s) => s.employeeCode?.toLowerCase()).filter(Boolean) as string[],
    );
    const seenNameDesig = new Set<string>();
    const seenCodes = new Set<string>();

    for (const { rowNumber, data } of mappedRows) {
      const rowErrors: ImportRowError[] = [];
      const addErr = (field: string, code: string, message: string) => {
        rowErrors.push({ rowNumber, field, code, message });
      };

      const firstName = String(data.first_name ?? "")
        .normalize("NFC")
        .trim();
      const lastName = String(data.last_name ?? "")
        .normalize("NFC")
        .trim();
      const designation = String(data.designation ?? "")
        .normalize("NFC")
        .trim();
      const department =
        String(data.department ?? "")
          .normalize("NFC")
          .trim() || null;
      const employeeCode =
        String(data.employee_code ?? "")
          .normalize("NFC")
          .trim() || null;
      const employmentType =
        String(data.employment_type ?? "")
          .trim()
          .toLowerCase() || "full_time";

      if (!firstName) addErr("first_name", "REQUIRED", "first_name is required.");
      if (!lastName) addErr("last_name", "REQUIRED", "last_name is required.");
      if (!designation) addErr("designation", "REQUIRED", "designation is required.");
      if (!VALID_EMPLOYMENT_TYPES.has(employmentType)) {
        addErr(
          "employment_type",
          "INVALID_ENUM",
          "employment_type must be full_time, part_time, contract, or visiting.",
        );
      }

      let joiningDateIso: string | null = null;
      const joinRaw = data.joining_date;
      if (joinRaw !== null && joinRaw !== undefined && String(joinRaw).trim() !== "") {
        const parsed = parseImportDate(joinRaw, job.dateFormat as ImportDateFormat);
        if (!parsed.ok) {
          addErr("joining_date", "INVALID_DATE", parsed.message);
        } else {
          joiningDateIso = parsed.isoDate;
        }
      }

      const qualRaw = String(data.qualifications ?? "")
        .normalize("NFC")
        .trim();
      const qualifications = qualRaw
        ? qualRaw
            .split(";")
            .map((q) => q.trim())
            .filter(Boolean)
            .map((degree) => ({ degree }))
        : [];

      if (rowErrors.length > 0) {
        errors.push(...rowErrors);
        continue;
      }

      const nameDesigKey = `${firstName.toLowerCase()}::${lastName.toLowerCase()}::${designation.toLowerCase()}`;
      const codeKey = employeeCode?.toLowerCase() ?? null;
      const isDuplicate =
        (codeKey ? existingCodes.has(codeKey) || seenCodes.has(codeKey) : false) ||
        existingNameDesig.has(nameDesigKey) ||
        seenNameDesig.has(nameDesigKey);

      if (isDuplicate) {
        skippedCount += 1;
      } else {
        seenNameDesig.add(nameDesigKey);
        if (codeKey) seenCodes.add(codeKey);
      }

      valid.push({
        rowNumber,
        firstName,
        lastName,
        designation,
        department,
        employeeCode,
        employmentType,
        joiningDateIso,
        qualifications,
        skipDuplicate: isDuplicate,
      });

      if (previewRows.length < 20) {
        previewRows.push({
          rowNumber,
          name: `${firstName} ${lastName}`,
          designation,
          status: isDuplicate ? "duplicate_skip" : "ready",
        });
      }
    }

    return { valid, errors, previewRows, skippedCount };
  }

  private async validateSubjectRows(
    tx: Prisma.TransactionClient,
    job: ImportJob,
    mappedRows: Array<{ rowNumber: number; data: Record<string, unknown> }>,
  ): Promise<{
    valid: NormalizedSubjectRow[];
    errors: ImportRowError[];
    previewRows: Array<Record<string, unknown>>;
    skippedCount: number;
  }> {
    const errors: ImportRowError[] = [];
    const valid: NormalizedSubjectRow[] = [];
    const previewRows: Array<Record<string, unknown>> = [];
    let skippedCount = 0;

    const existingSubjects = await tx.subject.findMany({
      where: { schoolId: job.schoolId, deletedAt: null },
      select: { code: true },
    });
    const existingCodes = new Set(existingSubjects.map((s) => s.code.toLowerCase()));
    const seenCodes = new Set<string>();

    for (const { rowNumber, data } of mappedRows) {
      const code = String(data.code ?? "")
        .normalize("NFC")
        .trim();
      const name = String(data.name ?? "")
        .normalize("NFC")
        .trim();
      const electiveRaw = String(data.is_elective ?? "false")
        .trim()
        .toLowerCase();

      if (!code) {
        errors.push({ rowNumber, field: "code", code: "REQUIRED", message: "code is required." });
        continue;
      }
      if (!name) {
        errors.push({ rowNumber, field: "name", code: "REQUIRED", message: "name is required." });
        continue;
      }
      if (!["true", "false", "1", "0", "yes", "no", ""].includes(electiveRaw)) {
        errors.push({
          rowNumber,
          field: "is_elective",
          code: "INVALID_BOOLEAN",
          message: "is_elective must be true or false.",
        });
        continue;
      }

      const isElective = ["true", "1", "yes"].includes(electiveRaw);
      const codeKey = code.toLowerCase();
      const isDuplicate = existingCodes.has(codeKey) || seenCodes.has(codeKey);
      if (isDuplicate) {
        skippedCount += 1;
      } else {
        seenCodes.add(codeKey);
      }

      valid.push({ rowNumber, code, name, isElective, skipDuplicate: isDuplicate });

      if (previewRows.length < 20) {
        previewRows.push({
          rowNumber,
          code,
          name,
          status: isDuplicate ? "duplicate_skip" : "ready",
        });
      }
    }

    return { valid, errors, previewRows, skippedCount };
  }

  async processDryRun(importJobId: string, schoolId: string): Promise<void> {
    await this.prisma.withTenant(schoolId, async (tx) => {
      const job = await tx.importJob.findFirst({
        where: { id: importJobId, schoolId },
      });
      if (!job) return;

      await tx.importJob.update({
        where: { id: job.id },
        data: { status: "validating", startedAt: new Date() },
      });

      try {
        const buffer = await this.verifyAndLoadSourceBuffer(job);
        const parsed = await parseImportBuffer(buffer, job.format as ImportFormat);
        const mapping = (job.columnMapping as Record<string, string> | null) ?? null;
        const mappedRows = parsed.rows.map((r) => ({
          rowNumber: r.rowNumber,
          data: this.mapRowValues(parsed.headers, r.values, mapping),
        }));

        let validRows = 0;
        let skippedCount = 0;
        let errors: ImportRowError[] = [];
        let matchedGuardians: MatchedGuardianPreviewDto[] = [];
        let previewRows: Array<Record<string, unknown>> = [];

        if (job.entityType === "students") {
          const res = await this.validateStudentRows(tx, job, mappedRows);
          validRows = res.valid.filter((v) => !v.skipDuplicate).length;
          skippedCount = res.skippedCount;
          errors = res.errors;
          matchedGuardians = res.matchedGuardians;
          previewRows = res.previewRows;
        } else if (job.entityType === "staff") {
          const res = await this.validateStaffRows(tx, job, mappedRows);
          validRows = res.valid.filter((v) => !v.skipDuplicate).length;
          skippedCount = res.skippedCount;
          errors = res.errors;
          previewRows = res.previewRows;
        } else {
          const res = await this.validateSubjectRows(tx, job, mappedRows);
          validRows = res.valid.filter((v) => !v.skipDuplicate).length;
          skippedCount = res.skippedCount;
          errors = res.errors;
          previewRows = res.previewRows;
        }

        let errorReportKey: string | null = null;
        let reportExpiresAt: Date | null = null;
        if (errors.length > 0) {
          errorReportKey = `imports/${schoolId}/${job.id}/errors.csv`;
          await this.storage.putProcessedObject({
            objectKey: errorReportKey,
            body: buildErrorReportCsv(errors),
            contentType: "text/csv; charset=utf-8",
          });
          reportExpiresAt = new Date(Date.now() + REPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
        }

        const finalStatus =
          validRows === 0 && skippedCount === 0 && errors.length > 0
            ? "dry_run_failed"
            : "dry_run_ready";

        await tx.importJob.update({
          where: { id: job.id },
          data: {
            status: finalStatus,
            totalRows: mappedRows.length,
            processedRows: mappedRows.length,
            validRows,
            skippedCount,
            errorCount: errors.length,
            matchedGuardians: matchedGuardians as unknown as Prisma.InputJsonValue,
            previewRows: previewRows as unknown as Prisma.InputJsonValue,
            errorSummary: errors.slice(0, 100) as unknown as Prisma.InputJsonValue,
            errorReportKey,
            reportExpiresAt,
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: job.createdByUserId,
            action: "IMPORT_DRY_RUN_COMPLETED",
            resource: "IMPORT_JOB",
            resourceId: job.id,
            payload: {
              importEntityType: job.entityType,
              totalRows: mappedRows.length,
              validRows,
              skippedCount,
              errorCount: errors.length,
            },
          },
        });
      } catch (err) {
        const safeMsg =
          err instanceof Error ? err.message.slice(0, 200) : "Dry run validation failed.";
        await tx.importJob.update({
          where: { id: job.id },
          data: {
            status: "dry_run_failed",
            errorMessage: safeMsg,
            completedAt: new Date(),
          },
        });
        await this.deleteSourceQuietly(tx, job);
      }
    });
  }

  private async reserveAdmissionBlock(
    tx: Prisma.TransactionClient,
    schoolId: string,
    academicYearId: string,
    yearPrefix: number,
    count: number,
    existingAdmSet: Set<string>,
  ): Promise<string[]> {
    if (count <= 0) return [];
    const allocated: string[] = [];

    while (allocated.length < count) {
      const remaining = count - allocated.length;
      const rows = await tx.$queryRaw<Array<{ current_value: bigint }>>`
        INSERT INTO "counters" ("school_id", "academic_year_id", "sequence_name", "current_value", "updated_at")
        VALUES (${schoolId}::uuid, ${academicYearId}::uuid, 'student_admission', ${BigInt(remaining)}, CURRENT_TIMESTAMP(3))
        ON CONFLICT ("school_id", "sequence_name", (COALESCE("academic_year_id", '00000000-0000-0000-0000-000000000000'::uuid)))
        DO UPDATE SET
          "current_value" = "counters"."current_value" + ${BigInt(remaining)},
          "updated_at" = CURRENT_TIMESTAMP(3)
        RETURNING "current_value"
      `;
      const endSeq = rows[0]?.current_value ?? BigInt(remaining);
      const startSeq = endSeq - BigInt(remaining) + 1n;

      for (let s = startSeq; s <= endSeq; s += 1n) {
        const candidate = formatAdmissionNumber(yearPrefix, s);
        if (!existingAdmSet.has(candidate)) {
          existingAdmSet.add(candidate);
          allocated.push(candidate);
        }
      }
    }

    return allocated;
  }

  private async advanceCounterPastCustomNumbers(
    tx: Prisma.TransactionClient,
    schoolId: string,
    academicYearId: string,
    yearPrefix: number,
    customAdmissionNumbers: string[],
  ): Promise<void> {
    const prefix = `${yearPrefix}/`;
    let maxSeq = 0n;
    for (const adm of customAdmissionNumbers) {
      if (adm.startsWith(prefix)) {
        const tail = adm.slice(prefix.length);
        if (/^\d+$/.test(tail)) {
          const val = BigInt(tail);
          if (val > maxSeq) maxSeq = val;
        }
      }
    }
    if (maxSeq > 0n) {
      await tx.$executeRaw`
        INSERT INTO "counters" ("school_id", "academic_year_id", "sequence_name", "current_value", "updated_at")
        VALUES (${schoolId}::uuid, ${academicYearId}::uuid, 'student_admission', ${maxSeq}, CURRENT_TIMESTAMP(3))
        ON CONFLICT ("school_id", "sequence_name", (COALESCE("academic_year_id", '00000000-0000-0000-0000-000000000000'::uuid)))
        DO UPDATE SET
          "current_value" = GREATEST("counters"."current_value", ${maxSeq}),
          "updated_at" = CURRENT_TIMESTAMP(3)
      `;
    }
  }

  private async deleteSourceQuietly(tx: Prisma.TransactionClient, job: ImportJob): Promise<void> {
    if (job.sourceDeletedAt) return;
    await this.storage.deleteObject(job.objectKey).catch(() => undefined);
    await tx.importJob.update({
      where: { id: job.id },
      data: { sourceDeletedAt: new Date() },
    });
  }

  async processCommit(importJobId: string, schoolId: string): Promise<void> {
    await this.prisma.withTenant(schoolId, async (tx) => {
      const job = await tx.importJob.findFirst({
        where: { id: importJobId, schoolId },
      });
      if (!job) return;

      let createdCount = 0;
      let skippedCount = 0;
      let allErrors: ImportRowError[] = [];

      try {
        const buffer = await this.verifyAndLoadSourceBuffer(job);
        const parsed = await parseImportBuffer(buffer, job.format as ImportFormat);
        const mapping = (job.columnMapping as Record<string, string> | null) ?? null;
        const mappedRows = parsed.rows.map((r) => ({
          rowNumber: r.rowNumber,
          data: this.mapRowValues(parsed.headers, r.values, mapping),
        }));

        if (job.entityType === "students") {
          const val = await this.validateStudentRows(tx, job, mappedRows);
          allErrors = val.errors;
          skippedCount = val.skippedCount;

          const toCreate = val.valid.filter((r) => !r.skipDuplicate);
          const year = await tx.academicYear.findFirstOrThrow({
            where: { id: job.academicYearId!, schoolId },
          });
          const yearPrefix = year.startDate.getUTCFullYear();

          const existingAdmRows = await tx.student.findMany({
            where: { schoolId },
            select: { admissionNumber: true },
          });
          const existingAdmSet = new Set(existingAdmRows.map((s) => s.admissionNumber));

          const customAdms = toCreate
            .map((r) => r.admissionNumber)
            .filter((x): x is string => Boolean(x));
          await this.advanceCounterPastCustomNumbers(tx, schoolId, year.id, yearPrefix, customAdms);

          const blankCount = toCreate.filter((r) => !r.admissionNumber).length;
          const reservedNumbers = await this.reserveAdmissionBlock(
            tx,
            schoolId,
            year.id,
            yearPrefix,
            blankCount,
            existingAdmSet,
          );
          let nextIdx = 0;

          const existingGuardians = await tx.guardian.findMany({
            where: { schoolId, deletedAt: null },
            select: { id: true, firstName: true, lastName: true, phone: true },
          });
          const guardianCache = new Map<string, string>();
          for (const g of existingGuardians) {
            const p = normalizePhoneNumber(g.phone) ?? g.phone.trim();
            const n = `${g.firstName} ${g.lastName}`.normalize("NFC").trim().toLowerCase();
            guardianCache.set(`${p}::${n}`, g.id);
          }

          const findOrCreateGuardian = async (
            firstName: string,
            lastName: string,
            phone: string,
            email: string | null,
            address: string | null,
          ): Promise<string> => {
            const key = `${phone}::${`${firstName} ${lastName}`.normalize("NFC").trim().toLowerCase()}`;
            const cached = guardianCache.get(key);
            if (cached) return cached;
            const createdG = await tx.guardian.create({
              data: { schoolId, firstName, lastName, phone, email, address },
              select: { id: true },
            });
            guardianCache.set(key, createdG.id);
            return createdG.id;
          };

          const CHUNK_SIZE = 100;
          for (let i = 0; i < toCreate.length; i += CHUNK_SIZE) {
            const chunk = toCreate.slice(i, i + CHUNK_SIZE);
            for (const row of chunk) {
              const adm = row.admissionNumber ?? reservedNumbers[nextIdx++]!;
              try {
                const student = await tx.student.create({
                  data: {
                    schoolId,
                    admissionNumber: adm,
                    firstName: row.firstName,
                    lastName: row.lastName,
                    dateOfBirth: new Date(`${row.dateOfBirthIso}T00:00:00.000Z`),
                    gender: row.gender,
                    status: row.status,
                    importHmac: row.importHmac,
                  },
                  select: { id: true },
                });

                const g1Id = await findOrCreateGuardian(
                  row.guardianFirstName,
                  row.guardianLastName,
                  row.guardianPhone,
                  row.guardianEmail,
                  row.guardianAddress,
                );
                await tx.studentGuardian.create({
                  data: {
                    schoolId,
                    studentId: student.id,
                    guardianId: g1Id,
                    relationship: row.guardianRelationship,
                    isPrimary: true,
                    hasPortalAccess: false,
                  },
                });

                if (row.guardian2FirstName && row.guardian2Phone && row.guardian2Relationship) {
                  const g2Id = await findOrCreateGuardian(
                    row.guardian2FirstName,
                    row.guardian2LastName ?? "-",
                    row.guardian2Phone,
                    row.guardian2Email,
                    null,
                  );
                  if (g2Id !== g1Id) {
                    await tx.studentGuardian.create({
                      data: {
                        schoolId,
                        studentId: student.id,
                        guardianId: g2Id,
                        relationship: row.guardian2Relationship,
                        isPrimary: false,
                        hasPortalAccess: false,
                      },
                    });
                  }
                }

                await tx.enrollment.create({
                  data: {
                    schoolId,
                    studentId: student.id,
                    academicYearId: year.id,
                    sectionId: row.sectionId,
                    rollNumber: row.rollNumber,
                    status: "active",
                  },
                });
                createdCount += 1;
              } catch {
                allErrors.push({
                  rowNumber: row.rowNumber,
                  field: "row",
                  code: "COMMIT_CONFLICT",
                  message: "Row conflicted with concurrent data changes during commit.",
                });
              }
            }

            await tx.importJob.update({
              where: { id: job.id },
              data: {
                processedRows: Math.min(i + chunk.length, toCreate.length),
                createdCount,
              },
            });
          }
        } else if (job.entityType === "staff") {
          const val = await this.validateStaffRows(tx, job, mappedRows);
          allErrors = val.errors;
          skippedCount = val.skippedCount;
          const toCreate = val.valid.filter((r) => !r.skipDuplicate);

          for (const row of toCreate) {
            await tx.staffProfile.create({
              data: {
                schoolId,
                firstName: row.firstName,
                lastName: row.lastName,
                designation: row.designation,
                department: row.department,
                employeeCode: row.employeeCode,
                employmentType: row.employmentType,
                joiningDate: row.joiningDateIso
                  ? new Date(`${row.joiningDateIso}T00:00:00.000Z`)
                  : null,
                qualifications: row.qualifications as unknown as Prisma.InputJsonValue,
              },
            });
            createdCount += 1;
          }
        } else {
          const val = await this.validateSubjectRows(tx, job, mappedRows);
          allErrors = val.errors;
          skippedCount = val.skippedCount;
          const toCreate = val.valid.filter((r) => !r.skipDuplicate);

          for (const row of toCreate) {
            await tx.subject.create({
              data: {
                schoolId,
                code: row.code,
                name: row.name,
                isElective: row.isElective,
              },
            });
            createdCount += 1;
          }
        }

        let errorReportKey = job.errorReportKey;
        let reportExpiresAt = job.reportExpiresAt;
        if (allErrors.length > 0) {
          errorReportKey = `imports/${schoolId}/${job.id}/errors.csv`;
          await this.storage.putProcessedObject({
            objectKey: errorReportKey,
            body: buildErrorReportCsv(allErrors),
            contentType: "text/csv; charset=utf-8",
          });
          reportExpiresAt = new Date(Date.now() + REPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
        }

        const finalStatus = allErrors.length > 0 ? "completed_with_errors" : "completed";

        await tx.importJob.update({
          where: { id: job.id },
          data: {
            status: finalStatus,
            processedRows: job.totalRows,
            createdCount,
            skippedCount,
            errorCount: allErrors.length,
            errorSummary: allErrors.slice(0, 100) as unknown as Prisma.InputJsonValue,
            errorReportKey,
            reportExpiresAt,
            completedAt: new Date(),
          },
        });

        await tx.auditLog.create({
          data: {
            schoolId,
            userId: job.createdByUserId,
            action: "IMPORT_COMMIT_COMPLETED",
            resource: "IMPORT_JOB",
            resourceId: job.id,
            payload: {
              importEntityType: job.entityType,
              createdCount,
              skippedCount,
              errorCount: allErrors.length,
            },
          },
        });
      } catch (err) {
        const safeMsg = err instanceof Error ? err.message.slice(0, 200) : "Import commit failed.";
        await tx.importJob.update({
          where: { id: job.id },
          data: {
            status: "failed",
            errorMessage: safeMsg,
            completedAt: new Date(),
          },
        });
        await tx.auditLog.create({
          data: {
            schoolId,
            userId: job.createdByUserId,
            action: "IMPORT_JOB_FAILED",
            resource: "IMPORT_JOB",
            resourceId: job.id,
            payload: {
              importEntityType: job.entityType,
              createdCount,
              errorCount: allErrors.length,
            },
          },
        });
      } finally {
        await this.deleteSourceQuietly(tx, job);
      }
    });
  }

  async cleanupExpiredImports(): Promise<{
    sourcesDeleted: number;
    reportsDeleted: number;
  }> {
    const now = new Date();
    const sourceCutoff = new Date(now.getTime() - SOURCE_MAX_AGE_HOURS * 60 * 60 * 1000);
    let sourcesDeleted = 0;
    let reportsDeleted = 0;

    // Platform-level cleanup iterates active school IDs under withTenant
    const schools = await this.prisma.school.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });

    for (const s of schools) {
      await this.prisma.withTenant(s.id, async (tx) => {
        const staleSources = await tx.importJob.findMany({
          where: {
            schoolId: s.id,
            sourceDeletedAt: null,
            createdAt: { lt: sourceCutoff },
          },
          select: { id: true, objectKey: true },
        });
        for (const row of staleSources) {
          await this.storage.deleteObject(row.objectKey).catch(() => undefined);
          await tx.importJob.update({
            where: { id: row.id },
            data: { sourceDeletedAt: now },
          });
          sourcesDeleted += 1;
        }

        const expiredReports = await tx.importJob.findMany({
          where: {
            schoolId: s.id,
            reportDeletedAt: null,
            errorReportKey: { not: null },
            reportExpiresAt: { lt: now },
          },
          select: { id: true, errorReportKey: true },
        });
        for (const row of expiredReports) {
          if (row.errorReportKey) {
            await this.storage.deleteObject(row.errorReportKey).catch(() => undefined);
          }
          await tx.importJob.update({
            where: { id: row.id },
            data: { reportDeletedAt: now },
          });
          reportsDeleted += 1;
        }
      });
    }

    return { sourcesDeleted, reportsDeleted };
  }

  async sweepStuckJobs(): Promise<number> {
    const cutoff = new Date(Date.now() - STUCK_JOB_MINUTES * 60 * 1000);
    let swept = 0;
    const schools = await this.prisma.school.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    for (const s of schools) {
      await this.prisma.withTenant(s.id, async (tx) => {
        const res = await tx.importJob.updateMany({
          where: {
            schoolId: s.id,
            status: { in: ["pending_dry_run", "validating", "committing"] },
            updatedAt: { lt: cutoff },
          },
          data: {
            status: "failed",
            errorMessage: "Import job timed out after 10 minutes.",
            completedAt: new Date(),
          },
        });
        swept += res.count;
      });
    }
    return swept;
  }
}
