import * as crypto from "node:crypto";

function deriveAesKey(masterSecret: string): Buffer {
  return crypto.createHash("sha256").update(masterSecret, "utf8").digest();
}

export function encryptDeviceSecret(plaintext: string, masterSecret: string): string {
  const iv = crypto.randomBytes(12);
  const key = deriveAesKey(masterSecret);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptDeviceSecret(ciphertext: string, masterSecret: string): string {
  const parts = ciphertext.split(":");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("Invalid encrypted device secret format");
  }
  const iv = Buffer.from(parts[0], "hex");
  const tag = Buffer.from(parts[1], "hex");
  const encrypted = Buffer.from(parts[2], "hex");
  const key = deriveAesKey(masterSecret);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function verifyDeviceHmacSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  providedHex: string,
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();
  const actual = Buffer.from(providedHex, "hex");
  if (expected.length !== actual.length) {
    return false;
  }
  return crypto.timingSafeEqual(expected, actual);
}

export function sanitizeCsvCell(value: string): string {
  const trimmed = value ?? "";
  const safe = /^[=+\-@\t\r]/.test(trimmed) ? `'${trimmed}` : trimmed;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
