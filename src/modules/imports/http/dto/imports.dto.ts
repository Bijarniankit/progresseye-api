import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { MAX_IMPORT_FILE_BYTES } from "../../../../infra/storage/s3-storage.service";

export const importEntityEnum = z.enum(["students", "staff", "subjects"]);
export const importFormatEnum = z.enum(["csv", "xlsx"]);
export const importDateFormatEnum = z.enum(["DD/MM/YYYY", "YYYY-MM-DD", "AUTO"]);

const createUploadUrlSchema = z.object({
  entityType: importEntityEnum,
  format: importFormatEnum,
  fileName: z.string().trim().min(1).max(160),
  contentType: z.string().trim().min(1).max(120),
  fileSizeBytes: z.number().int().min(1).max(MAX_IMPORT_FILE_BYTES),
});

export class CreateImportUploadUrlDto extends createZodDto(createUploadUrlSchema) {}

const createImportJobSchema = z.object({
  entityType: importEntityEnum,
  format: importFormatEnum,
  dateFormat: importDateFormatEnum.default("DD/MM/YYYY"),
  academicYearId: z.string().uuid().optional(),
  objectKey: z.string().trim().min(1).max(300),
  fileHash: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, "fileHash must be a lowercase 64-character SHA-256 hex digest"),
  fileSizeBytes: z.number().int().min(1).max(MAX_IMPORT_FILE_BYTES),
  columnMapping: z.record(z.string().trim().min(1), z.string().trim().min(1)).optional(),
});

export class CreateImportJobDto extends createZodDto(createImportJobSchema) {}

const commitImportJobSchema = z.object({
  confirmWithErrors: z.boolean().default(false),
});

export class CommitImportJobDto extends createZodDto(commitImportJobSchema) {}

export class ImportUploadPostResponseDto {
  @ApiProperty()
  jobId!: string;

  @ApiProperty()
  objectKey!: string;

  @ApiProperty()
  url!: string;

  @ApiProperty({ type: "object", additionalProperties: { type: "string" } })
  fields!: Record<string, string>;

  @ApiProperty()
  maxSizeBytes!: number;

  @ApiProperty()
  expiresInSeconds!: number;
}

export class MatchedGuardianPreviewDto {
  @ApiProperty()
  maskedName!: string;

  @ApiProperty()
  phoneLast4!: string;

  @ApiProperty({ type: [Number] })
  rowNumbers!: number[];
}

export class ImportRowErrorDto {
  @ApiProperty()
  rowNumber!: number;

  @ApiProperty()
  field!: string;

  @ApiProperty()
  code!: string;

  @ApiProperty()
  message!: string;
}

export class ImportJobResponseDto {
  @ApiProperty()
  id!: string;

  @ApiProperty({ enum: ["students", "staff", "subjects"] })
  entityType!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  academicYearId!: string | null;

  @ApiProperty({ enum: ["csv", "xlsx"] })
  format!: string;

  @ApiProperty({ enum: ["DD/MM/YYYY", "YYYY-MM-DD", "AUTO"] })
  dateFormat!: string;

  @ApiProperty()
  status!: string;

  @ApiProperty()
  totalRows!: number;

  @ApiProperty()
  processedRows!: number;

  @ApiProperty()
  validRows!: number;

  @ApiProperty()
  createdCount!: number;

  @ApiProperty()
  skippedCount!: number;

  @ApiProperty()
  errorCount!: number;

  @ApiProperty({ type: [MatchedGuardianPreviewDto] })
  matchedGuardians!: MatchedGuardianPreviewDto[];

  @ApiProperty({ type: "array", items: { type: "object", additionalProperties: true } })
  previewRows!: Array<Record<string, unknown>>;

  @ApiProperty({ type: [ImportRowErrorDto] })
  errorSummary!: ImportRowErrorDto[];

  @ApiProperty()
  hasErrorReport!: boolean;

  @ApiPropertyOptional({ type: String, nullable: true })
  errorMessage!: string | null;

  @ApiProperty()
  createdAt!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  completedAt!: string | null;
}

export class ImportJobListResponseDto {
  @ApiProperty({ type: [ImportJobResponseDto] })
  items!: ImportJobResponseDto[];

  @ApiProperty()
  total!: number;
}

export class ImportErrorReportUrlResponseDto {
  @ApiProperty()
  signedUrl!: string;

  @ApiProperty()
  expiresInSeconds!: number;
}
