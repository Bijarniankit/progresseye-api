import net from "node:net";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const FEATURE_CATALOG = [
  "biometric_attendance",
  "online_payments",
  "transport_gps",
  "hostel_management",
  "counseling_notes",
] as const;

export type FeatureKey = (typeof FEATURE_CATALOG)[number];

export function isValidFeatureKey(key: string): key is FeatureKey {
  return (FEATURE_CATALOG as readonly string[]).includes(key);
}

function isDisallowedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  const a = parts[0];
  const b = parts[1];
  const c = parts[2];
  const d = parts[3];
  if (
    parts.length !== 4 ||
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    [a, b, c, d].some((n) => Number.isNaN(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  if (a === 0 || a === 10 || a === 127) return true; // unspecified, RFC1918, loopback
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseIpv6Words(ip: string): number[] | null {
  const normalized = ip.toLowerCase();
  const [leftRaw, rightRaw, ...extra] = normalized.split("::");
  if (extra.length > 0 || leftRaw === undefined) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) return null;
      if (token.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1 || !net.isIPv4(token)) {
          return null;
        }
        const octets = token.split(".").map((n) => Number.parseInt(n, 10));
        const o0 = octets[0];
        const o1 = octets[1];
        const o2 = octets[2];
        const o3 = octets[3];
        if (
          octets.length !== 4 ||
          o0 === undefined ||
          o1 === undefined ||
          o2 === undefined ||
          o3 === undefined
        ) {
          return null;
        }
        words.push((o0 << 8) | o1, (o2 << 8) | o3);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };

  if (rightRaw !== undefined) {
    const leftWords = parseSide(leftRaw, false);
    const rightWords = parseSide(rightRaw, true);
    if (!leftWords || !rightWords) return null;
    const missing = 8 - (leftWords.length + rightWords.length);
    if (missing < 1) return null;
    return [...leftWords, ...new Array<number>(missing).fill(0), ...rightWords];
  }

  const allWords = parseSide(leftRaw, true);
  if (!allWords || allWords.length !== 8) return null;
  return allWords;
}

function isDisallowedIpv6(ip: string): boolean {
  const words = parseIpv6Words(ip);
  if (!words) return true;

  const w0 = words[0] ?? 0;
  const w1 = words[1] ?? 0;
  const w2 = words[2] ?? 0;
  const w3 = words[3] ?? 0;
  const w4 = words[4] ?? 0;
  const w5 = words[5] ?? 0;
  const w6 = words[6] ?? 0;
  const w7 = words[7] ?? 0;

  // :: and ::1
  if (
    w0 === 0 &&
    w1 === 0 &&
    w2 === 0 &&
    w3 === 0 &&
    w4 === 0 &&
    w5 === 0 &&
    w6 === 0 &&
    (w7 === 0 || w7 === 1)
  ) {
    return true;
  }

  // ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
  if ((w0 & 0xfe00) === 0xfc00 || (w0 & 0xffc0) === 0xfe80 || (w0 & 0xff00) === 0xff00) {
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && (w5 === 0xffff || w5 === 0)) {
    const mappedV4 = `${w6 >> 8}.${w6 & 0xff}.${w7 >> 8}.${w7 & 0xff}`;
    return isDisallowedIpv4(mappedV4);
  }

  return false;
}

export function isSafePublicHttpsWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;

    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!rawHost) return false;

    if (
      rawHost === "localhost" ||
      rawHost.endsWith(".localhost") ||
      rawHost.endsWith(".local") ||
      rawHost.endsWith(".internal")
    ) {
      return false;
    }

    const ipVersion = net.isIP(rawHost);
    if (ipVersion === 4) {
      return !isDisallowedIpv4(rawHost);
    }
    if (ipVersion === 6) {
      return !isDisallowedIpv6(rawHost);
    }

    // Require at least one dot for public DNS hostname (rejects single-label internal hostnames)
    return rawHost.includes(".");
  } catch {
    return false;
  }
}

/**
 * Strict, bounded schema for optional feature configuration.
 * Rejects unknown/arbitrary JSON keys to prevent unvetted payload storage.
 */
export const featureConfigSchema = z
  .object({
    provider: z.string().trim().min(1).max(64).optional(),
    webhookUrl: z
      .string()
      .url()
      .max(255)
      .refine(isSafePublicHttpsWebhookUrl, {
        message:
          "webhookUrl must use https and target a public hostname or IP (loopback, private, link-local, and internal hosts are forbidden).",
      })
      .optional(),
    threshold: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

export type FeatureConfig = z.infer<typeof featureConfigSchema>;

export const toggleFeatureSchema = z.object({
  isEnabled: z.boolean(),
  config: featureConfigSchema.optional(),
});

export class ToggleFeatureDto extends createZodDto(toggleFeatureSchema) {}
