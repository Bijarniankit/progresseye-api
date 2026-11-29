export const AUDITED_ENTITIES = [
  "SCHOOL",
  "ROLE",
  "USER",
  "SCHOOL_INVITE",
  "SCHOOL_FEATURE",
  "ACADEMIC_YEAR",
  "GENERIC",
] as const;

export type AuditedEntity = (typeof AUDITED_ENTITIES)[number];

export const PERSONAL_AUDIT_FIELDS: ReadonlySet<string> = new Set([
  "email",
  "firstName",
  "lastName",
  "inviteEmail",
  "phone",
  "mobile",
  "address",
]);

export const AUDIT_FIELD_ALLOWLIST: Record<AuditedEntity, readonly string[]> = {
  SCHOOL: ["name", "slug", "isActive", "subscriptionPlanId", "fields"],
  ROLE: ["name", "slug", "description", "isSystem", "permissionCodes", "fields"],
  USER: ["email", "firstName", "lastName", "isActive", "isTwoFactorEnabled", "fields"],
  SCHOOL_INVITE: [
    "roleId",
    "roleSlug",
    "email",
    "firstName",
    "lastName",
    "expiresAt",
    "usedAt",
    "revokedAt",
    "fields",
  ],
  SCHOOL_FEATURE: ["featureKey", "isEnabled", "fields"],
  ACADEMIC_YEAR: ["name", "startDate", "endDate", "isCurrent", "fields"],
  GENERIC: ["id", "action", "status", "fields"],
};

/**
 * Filters a snapshot object strictly to the entity's allow-listed fields
 * and masks any personal fields as "[CHANGED]".
 */
export function sanitizeAuditSnapshot(
  entity: AuditedEntity,
  snapshot: Record<string, unknown> | undefined | null,
): Record<string, unknown> | undefined {
  if (!snapshot || typeof snapshot !== "object") {
    return undefined;
  }

  const allowed = new Set<string>(AUDIT_FIELD_ALLOWLIST[entity]);
  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(snapshot)) {
    if (!allowed.has(key)) {
      continue;
    }
    if (PERSONAL_AUDIT_FIELDS.has(key)) {
      sanitized[key] = "[CHANGED]";
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}
