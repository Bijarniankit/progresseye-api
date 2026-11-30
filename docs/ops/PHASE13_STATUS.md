# Phase 13 Status — Authorization, Platform Governance & Onboarding

> **Status**: Complete (API)  
> **Scope**: `progresseye-api` Phases 13a, 13b-1, 13b-2a, and 13b-2b

---

## 1. Completed in Phase 13

- **Phase 13a — RBAC & Role Designer**:
  - CASL ability engine (`AbilityFactory`), `PoliciesGuard`, `@RequirePermission`, `@Authenticated`, `@Public`, and 100% route permission coverage + committed route snapshot (`49` routes).
  - Redis permission cache (`PermissionCacheService`) with 250ms timeout, PostgreSQL fallback, and transactional rollback on cache eviction failure.
  - Custom role CRUD, clone, assign/unassign, anti-escalation subset checks, and last-admin lockout protection.
- **Phase 13b-1 — System Tenant, Platform Auth & Provisioning**:
  - Dedicated system tenant (`00000000-0000-0000-0000-000000000001`, `system-platform`), `platform_admin` role, `PlatformGuard` (uncached DB verification on every request), and `platform_audit_logs` (append-only).
  - `POST /api/v1/platform/auth/*` login and mandatory TOTP 2FA flow.
  - PostgreSQL `SECURITY DEFINER` function `platform_provision_school` and `withPlatformTenant` cross-tenant wrapper.
- **Phase 13b-2a — 44-Permission Matrix, Guard-Level 2FA & School Invites**:
  - Canonical 44-permission catalog (`finance.payment.pay` for `parent`, `people.student.read` trimmed from `librarian`, `transport_manager`, `hostel_warden`, `nurse`, `counselor`), per-school RLS migration under `FORCE ROW LEVEL SECURITY`.
  - System-slug/token refusal across all 6 tenant auth endpoints (`login`, `forgot-password`, `reset-password`, `verify-email`, `verify-email/resend`, `refresh`).
  - Guard-level 2FA enforcement in `PoliciesGuard` (`platform_admin`, `principal`, `accountant`) with exact exemptions (`2fa/setup`, `2fa/enable`, `logout`, `sessions`, `sessions/:id`).
  - `school_invites` (`CITEXT` email, Phase 11 RLS, `SELECT/INSERT/UPDATE` grants), `POST /api/v1/platform/schools/:id/invites`, `POST /api/v1/identity/invites`, and `POST /api/v1/auth/invites/join` (`2fa_setup_pending` token flow).
- **Phase 13b-2b — Feature Flags, Subscription Plans & `AuditInterceptor`**:
  - Global read-only `subscription_plans` catalog (`starter`, `growth`, `enterprise`) linked via `schools.subscription_plan_id` and seeding `school_features` at provisioning.
  - Tenant-scoped `school_features` with Phase 11 RLS, fixed 5-key `FEATURE_CATALOG`, `FeatureCacheService` with transactional rollback on eviction failure, `FeatureFlagsGuard` + `@RequireFeature`, `PUT /api/v1/platform/schools/:id/features/:featureKey`, and `GET /api/v1/identity/features`.
  - Global `AuditInterceptor` with `AsyncLocalStorage` (`AuditContextService`), typed `AUDIT_FIELD_ALLOWLIST`, `"[CHANGED]"` PII masking, auth body exclusion, short retry + documented post-commit 500 semantics, `@AuditHandledInTransaction` / `@AuditExempt` coverage test, and `TODO-REAL-DATA` retention placeholders.

---

## 2. Explicitly Deferred Items

1. **Attribute-Based Access Control (ABAC) Rules** -> Deferred to **Phases 15 / 16** (student-data permissions remain unwired until `sections` and `guardians` tables exist).
2. **Invite Revocation & Pending-Invite Invalidation** -> Deferred via **BACKLOG Item 25** (`tenancy.invite.revoke` route + auto-revoking older pending invites).
3. **2FA-Required Role List Expansion & Disable Refusal** -> Deferred via **BACKLOG Items 23 & 24** (revisit `SENSITIVE_PERMISSIONS` as domain modules land; refuse `/auth/2fa/disable` for 2FA-required roles).
4. **Platform Audit Viewer Endpoints** -> Deferred to **Phase 14 / Admin Ops** (read-only querying UI/API for `platform_audit_logs`).
5. **Post-Commit Outbox Invite Email Dispatch & `school_invites` Purge Job** -> Deferred via **BACKLOG Items 26 & 27**.
6. **Frontend Web Pages (`progresseye-web`)** -> Deferred to **Phase 14** (out of scope for Phase 13 API).
