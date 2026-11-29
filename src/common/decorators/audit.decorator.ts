import { SetMetadata } from "@nestjs/common";

export const AUDIT_HANDLED_IN_TX_KEY = "audit_handled_in_tx";
export const AUDIT_EXEMPT_KEY = "audit_exempt";

/**
 * Marks a mutating route as atomically audited inside the service's own DB transaction.
 * AuditInterceptor skips duplicate logging for these routes.
 */
export const AuditHandledInTransaction = (justification: string) => {
  if (!justification || justification.trim().length === 0) {
    throw new Error("@AuditHandledInTransaction() requires a non-empty justification.");
  }
  return SetMetadata(AUDIT_HANDLED_IN_TX_KEY, justification);
};

/**
 * Marks a mutating route as explicitly exempt from AuditInterceptor (e.g., login/public lead).
 */
export const AuditExempt = (justification: string) => {
  if (!justification || justification.trim().length === 0) {
    throw new Error("@AuditExempt() requires a non-empty justification.");
  }
  return SetMetadata(AUDIT_EXEMPT_KEY, justification);
};
