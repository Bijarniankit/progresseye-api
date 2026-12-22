import sharp from "sharp";

export const ALLOWED_PHOTO_FORMATS = new Set(["jpeg", "png", "webp"]);
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
export const MAX_PHOTO_WIDTH = 5000;
export const MAX_PHOTO_HEIGHT = 5000;
export const MAX_INPUT_PIXELS = 25_000_000;

export interface ProcessedStudentPhoto {
  profileBuffer: Buffer;
  thumbBuffer: Buffer;
  contentType: "image/webp";
  originalFormat: string;
  width: number;
  height: number;
}

export class PhotoValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PhotoValidationError";
  }
}

/**
 * Validates raw uploaded image bytes (size, magic format, dimensions),
 * strips EXIF/metadata, and produces resized WebP profile and thumbnail variants.
 */
export async function processStudentPhotoBuffer(
  inputBuffer: Buffer,
): Promise<ProcessedStudentPhoto> {
  if (inputBuffer.byteLength === 0 || inputBuffer.byteLength > MAX_PHOTO_BYTES) {
    throw new PhotoValidationError("Photo exceeds 5 MB limit or is empty.");
  }

  const instance = sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS });
  const metadata = await instance.metadata().catch(() => {
    throw new PhotoValidationError("Unsupported or corrupted image file.");
  });

  if (!metadata.format || !ALLOWED_PHOTO_FORMATS.has(metadata.format)) {
    throw new PhotoValidationError("Only JPEG, PNG, and WebP images are allowed.");
  }

  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width <= 0 || height <= 0 || width > MAX_PHOTO_WIDTH || height > MAX_PHOTO_HEIGHT) {
    throw new PhotoValidationError("Image dimensions exceed maximum allowed bounds.");
  }

  // .rotate() normalizes orientation; omitting keepMetadata()/withMetadata() strips all EXIF/ICC.
  const profileBuffer = await sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize(512, 512, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 84 })
    .toBuffer();

  const thumbBuffer = await sharp(inputBuffer, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize(160, 160, { fit: "cover" })
    .webp({ quality: 80 })
    .toBuffer();

  return {
    profileBuffer,
    thumbBuffer,
    contentType: "image/webp",
    originalFormat: metadata.format,
    width,
    height,
  };
}
