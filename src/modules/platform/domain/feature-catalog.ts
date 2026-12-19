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

function isDisallowedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    const mappedV4 = normalized.slice("::ffff:".length);
    if (net.isIPv4(mappedV4)) {
      return isDisallowedIpv4(mappedV4);
    }
  }
  // ULA fc00::/7 (fc.. / fd..) and link-local fe80::/10 (fe8.. / fe9.. / fea.. / feb..)
  if (/^(fc|fd|fe[89ab])/i.test(normalized)) return true;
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
