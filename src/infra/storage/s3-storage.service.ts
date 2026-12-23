import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Injectable } from "@nestjs/common";
import { AppConfigService } from "../../config/config.service";

export const MAX_STUDENT_PHOTO_BYTES = 5 * 1024 * 1024;
export const PHOTO_UPLOAD_TTL_SECONDS = 300;
export const PHOTO_READ_TTL_SECONDS = 120;
export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;
export const IMPORT_UPLOAD_TTL_SECONDS = 600;
export const IMPORT_REPORT_READ_TTL_SECONDS = 60;

export interface PresignedPhotoPostResult {
  url: string;
  fields: Record<string, string>;
  maxSizeBytes: number;
  expiresInSeconds: number;
}

@Injectable()
export class S3StorageService {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(private readonly configService: AppConfigService) {
    const endpoint = this.configService.get("S3_ENDPOINT");
    const region = this.configService.get("S3_REGION");
    const accessKeyId = this.configService.get("S3_ACCESS_KEY_ID");
    const secretAccessKey = this.configService.get("S3_SECRET_ACCESS_KEY");
    const forcePathStyle = this.configService.get("S3_FORCE_PATH_STYLE") === "true";

    this.bucket = this.configService.get("S3_BUCKET");
    this.client = new S3Client({
      endpoint,
      region,
      forcePathStyle,
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  async ensureBucketExists(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client
        .send(new CreateBucketCommand({ Bucket: this.bucket }))
        .catch(() => undefined);
    }
  }

  async createPresignedPhotoPost(params: {
    objectKey: string;
    contentType: "image/jpeg" | "image/png" | "image/webp";
    maxSizeBytes?: number;
  }): Promise<PresignedPhotoPostResult> {
    const maxSizeBytes = params.maxSizeBytes ?? MAX_STUDENT_PHOTO_BYTES;
    const { url, fields } = await createPresignedPost(this.client, {
      Bucket: this.bucket,
      Key: params.objectKey,
      Expires: PHOTO_UPLOAD_TTL_SECONDS,
      Conditions: [
        ["content-length-range", 1, maxSizeBytes],
        ["eq", "$Content-Type", params.contentType],
      ],
      Fields: {
        "Content-Type": params.contentType,
      },
    });
    return {
      url,
      fields,
      maxSizeBytes,
      expiresInSeconds: PHOTO_UPLOAD_TTL_SECONDS,
    };
  }

  async getSignedPhotoReadUrl(objectKey: string): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
      { expiresIn: PHOTO_READ_TTL_SECONDS },
    );
  }

  async getObjectBuffer(objectKey: string): Promise<{ buffer: Buffer; contentLength: number }> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }),
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) {
      throw new Error("Empty object body returned from storage.");
    }
    const buffer = Buffer.from(bytes);
    return {
      buffer,
      contentLength: res.ContentLength ?? buffer.byteLength,
    };
  }

  async putProcessedObject(params: {
    objectKey: string;
    body: Buffer;
    contentType: string;
  }): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: params.objectKey,
        Body: params.body,
        ContentType: params.contentType,
      }),
    );
  }

  async deleteObject(objectKey: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      }),
    );
  }

  async headObject(
    objectKey: string,
  ): Promise<{ contentLength: number; contentType: string | undefined }> {
    const res = await this.client.send(
      new HeadObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      }),
    );
    return {
      contentLength: res.ContentLength ?? 0,
      contentType: res.ContentType,
    };
  }

  async createPresignedImportPost(params: {
    objectKey: string;
    contentType: string;
    maxSizeBytes?: number;
  }): Promise<PresignedPhotoPostResult> {
    const maxSizeBytes = params.maxSizeBytes ?? MAX_IMPORT_FILE_BYTES;
    const { url, fields } = await createPresignedPost(this.client, {
      Bucket: this.bucket,
      Key: params.objectKey,
      Expires: IMPORT_UPLOAD_TTL_SECONDS,
      Conditions: [
        ["content-length-range", 1, maxSizeBytes],
        ["eq", "$Content-Type", params.contentType],
      ],
      Fields: {
        "Content-Type": params.contentType,
      },
    });
    return {
      url,
      fields,
      maxSizeBytes,
      expiresInSeconds: IMPORT_UPLOAD_TTL_SECONDS,
    };
  }

  async getSignedImportReportReadUrl(
    objectKey: string,
    filename = "import-errors.csv",
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      }),
      { expiresIn: IMPORT_REPORT_READ_TTL_SECONDS },
    );
  }
}
