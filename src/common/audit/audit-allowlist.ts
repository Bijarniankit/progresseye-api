export const AUDITED_ENTITIES = [
  "SCHOOL",
  "ROLE",
  "USER",
  "SCHOOL_INVITE",
  "SCHOOL_FEATURE",
  "ACADEMIC_YEAR",
  "TERM",
  "SCHOOL_CLASS",
  "SECTION",
  "SUBJECT",
  "SECTION_SUBJECT",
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
  TERM: ["academicYearId", "name", "startDate", "endDate", "sortOrder", "fields"],
  SCHOOL_CLASS: ["name", "code", "sortOrder", "fields"],
  SECTION: ["academicYearId", "classId", "name", "capacity", "classTeacherUserId", "fields"],
  SUBJECT: ["name", "code", "isElective", "fields"],
  SECTION_SUBJECT: ["sectionId", "subjectId", "teacherUserId", "fields"],
  GENERIC: ["id", "action", "status", "fields"],
};

/**
 * Filters a snapshot object strictly to the entity's allow-listed fields
 * and masks personal fields as "[CHANGED]" only when they differ from the counterpart snapshot
 * (or when no counterpart snapshot is provided).
 */
export function sanitizeAuditSnapshot(
  entity: AuditedEntity,
  snapshot: Record<string, unknown> | undefined | null,
  counterpart?: Record<string, unknown> | null,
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
      if (
        counterpart &&
        typeof counterpart === "object" &&
        Object.hasOwn(counterpart, key) &&
        counterpart[key] === value
      ) {
        continue;
      }
      sanitized[key] = "[CHANGED]";
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}
