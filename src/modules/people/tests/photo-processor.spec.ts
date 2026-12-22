import sharp from "sharp";
import { PhotoValidationError, processStudentPhotoBuffer } from "../domain/photo-processor";

describe("Student Photo Processor (sharp)", () => {
  it("accepts JPEG, PNG, and WebP buffers, strips EXIF, and produces resized WebP variants", async () => {
    const jpegWithExif = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 20, g: 80, b: 200 } },
    })
      .withMetadata({ exif: { IFD0: { Make: "TestCam", Artist: "MinorPII" } } })
      .jpeg()
      .toBuffer();

    const processedJpeg = await processStudentPhotoBuffer(jpegWithExif);
    expect(processedJpeg.contentType).toBe("image/webp");
    expect(processedJpeg.originalFormat).toBe("jpeg");

    const profileMeta = await sharp(processedJpeg.profileBuffer).metadata();
    expect(profileMeta.format).toBe("webp");
    expect(profileMeta.width).toBeLessThanOrEqual(512);
    expect(profileMeta.exif).toBeUndefined();

    const thumbMeta = await sharp(processedJpeg.thumbBuffer).metadata();
    expect(thumbMeta.format).toBe("webp");
    expect(thumbMeta.width).toBe(160);
    expect(thumbMeta.height).toBe(160);

    const pngBuf = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 4,
        background: { r: 10, g: 20, b: 30, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const processedPng = await processStudentPhotoBuffer(pngBuf);
    expect(processedPng.originalFormat).toBe("png");

    const webpBuf = await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 50, g: 60, b: 70 } },
    })
      .webp()
      .toBuffer();
    const processedWebp = await processStudentPhotoBuffer(webpBuf);
    expect(processedWebp.originalFormat).toBe("webp");
  });

  it("rejects SVG, oversized (>5 MB), and corrupted buffers", async () => {
    const svgBuf = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="40"/></svg>',
    );
    await expect(processStudentPhotoBuffer(svgBuf)).rejects.toThrow(PhotoValidationError);

    const oversizedBuf = Buffer.alloc(5 * 1024 * 1024 + 1, 0xff);
    await expect(processStudentPhotoBuffer(oversizedBuf)).rejects.toThrow(PhotoValidationError);

    const garbageBuf = Buffer.from("not-an-image");
    await expect(processStudentPhotoBuffer(garbageBuf)).rejects.toThrow(PhotoValidationError);
  });
});
