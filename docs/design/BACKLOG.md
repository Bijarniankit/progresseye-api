# Phase 6 Technical & Maintenance Backlog

Deferred maintenance chores and dependency upgrades scheduled for execution at the start of Phase 6:

1. **pnpm packageManager**: Unify pnpm version in `package.json` (`packageManager: pnpm@12.11.2`), commit updated `pnpm-lock.yaml` with `packageManagerDependencies`, and remove hardcoded `version:` in CI `pnpm/action-setup` (PR #10 opened).
2. **dependabot.yml**: Add grouped weekly minor/patch updates and ignore semver-major bumps for core framework/tooling packages across both repositories (PR in progress).
3. **Actions v7 upgrades**: Bump and cryptographically pin `actions/checkout@v7.0.1`, `actions/setup-node@v7.1.0`, and `actions/upload-artifact@v7.0.2` in both workflow files (Completed: web PRs #1–#3 merged, api PRs #1–#3 merged).
4. **@types/node 24**: Upgrade `@types/node` in `progresseye-web` to `^24.x.x` matching the Node 24 runtime used in CI, `.nvmrc`, and Docker (closed Dependabot PR #7 for major v26; major ignored in `dependabot.yml`).
5. **Prisma 7**: Upgrade `prisma` CLI and `@prisma/client` from 6.19.3 to 7.x.x in `progresseye-api` in an isolated PR with migration verification (closed Dependabot PR #8; major ignored in `dependabot.yml`).
6. **TypeScript 6**: Upgrade `typescript` to 6.x in `progresseye-api` once compatible across NestJS and tooling (closed Dependabot PR #4; major ignored in `dependabot.yml`).
7. **Jest 30**: Upgrade `jest` and `@types/jest` to 30.x in `progresseye-api` once ts-jest / NestJS testing ecosystem stabilizes (closed Dependabot PR #7; major ignored in `dependabot.yml`).
8. **git identity**: Configure official `user.name` and `user.email` locally across both repositories per owner specification.
9. **branch protection**: Verify and enforce GitHub branch protection rules (`Linux Verification (ubuntu-latest)`, branch up to date, no force push/deletions) on `main` for both repos.

---

## Phase 10: Launch Readiness & Deployment Checklist

### 1. Trusted Proxy Reverse Proxy Configuration
- **Context**: Fastify is configured with `trustProxy: true` in `src/main.ts` to extract the true client IP from `X-Forwarded-For` headers.
- **Checklist Item**: When deploying to staging and production behind cloud load balancers (AWS ALB, Cloudflare edge, or Kubernetes Ingress / Traefik):
  - Ensure edge proxy strips untrusted client-supplied `X-Forwarded-For` headers before appending client IP.
  - Verify `X-Forwarded-Proto: https` is forwarded to ensure SSL redirection.
  - Verify rate limiter and HMAC IP hashing evaluate the true client IP.

### 2. Lead Data Retention Pruning Worker (`retention_until`)
- **Context**: The `retention_until` column is provisioned on `public_leads` table, but automated deletion is deliberately deferred pending legal sign-off.
- **Checklist Item**: Once legal counsel defines the statutory retention window under DPDP:
  - Implement a daily scheduled BullMQ queue job (`lead-retention-pruner`) to delete records where `retention_until < NOW()`.

### 3. Production Cloudflare Turnstile Configuration
- **Checklist Item**: Configure real Cloudflare Turnstile site key and secret key in production environment secrets; enable `TURNSTILE_ENABLED=true`.

### 4. Production Email Transport (AWS SES / Resend)
- **Checklist Item**: Replace local SMTP / Mailpit default with managed transactional email transport with SPF/DKIM verification.

### 5. Newsletter Double Opt-In Workflow
- **Checklist Item**: Implement double opt-in confirmation email token dispatch and verification endpoint for newsletter subscribers.

### 6. Audit Log Monthly Partition Provisioning & Maintenance Job
- **Context**: The `audit_logs` table is partitioned by month (`PARTITION BY RANGE (created_at)`).
- **Checklist Item**:
  - Implement a monthly scheduled BullMQ cron worker (`audit-partition-maintainer`) that verifies and pre-provisions child partition tables 2 months in advance (e.g. `CREATE TABLE IF NOT EXISTS audit_logs_yYYYYmMM PARTITION OF audit_logs FOR VALUES FROM (...) TO (...)`).
  - Automatically apply `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and policy grants on newly created child partitions.
  - Implement partition archival/dropping according to the statutory data retention policy once defined by legal review (`TODO-REAL-DATA` in `PLACEHOLDERS.md`).
  - **Default Partition Caveat (Detach / Move / Attach Procedure)**: In PostgreSQL, if rows for a target month have landed in the catch-all partition (`audit_logs_default`), directly creating or attaching that month's partition will fail with `ERROR: updated partition constraint for default partition "audit_logs_default" would be violated by some row`. The maintenance job must execute the following detach/move/attach sequence:
    1. Detach default partition: `ALTER TABLE audit_logs DETACH PARTITION audit_logs_default;`
    2. Move matching rows: `INSERT INTO audit_logs_yYYYYmMM SELECT * FROM audit_logs_default WHERE created_at >= 'YYYY-MM-01' AND created_at < 'YYYY-NEXT_MM-01';` followed by `DELETE FROM audit_logs_default WHERE created_at >= 'YYYY-MM-01' AND created_at < 'YYYY-NEXT_MM-01';`
    3. Attach new partition: `ALTER TABLE audit_logs ATTACH PARTITION audit_logs_yYYYYmMM FOR VALUES FROM ('YYYY-MM-01') TO ('YYYY-NEXT_MM-01');`
    4. Re-attach default partition: `ALTER TABLE audit_logs ATTACH PARTITION audit_logs_default DEFAULT;`

### 7. Provisioning Platform-Level Audit Log Sink (`platform_audit_logs`)
- **Context**: In Phase 11, `audit_logs` is strictly tenant-scoped with `school_id NOT NULL` and RLS enforced. Platform-level audit events (such as tenant provisioning, global administrative operations, and public lead submissions) cannot be stored in `audit_logs` without bypassing or weakening RLS.
- **Checklist Item**:
  - Provision a dedicated `platform_audit_logs` table (or external structured audit log sink) owned by the platform schema without tenant RLS constraints.
  - Implement platform audit logging service to capture tenant provisioning and cross-tenant platform events.

### 8. Validate `withTenant` schoolId against Request Tenant Context
- **Context**: `withTenant` currently validates that `schoolId` is a non-nil valid UUID. In HTTP request lifecycles where a tenant context is already active, callers should be restricted from passing an arbitrary `schoolId` that differs from the active request context unless explicitly marked as platform-initiated (e.g. platform admin impersonation or internal provisioning task).
- **Checklist Item**: Enhance `withTenant` to verify that when an active request tenant context is present, the target `schoolId` matches the request tenant ID unless an explicit platform bypass flag is provided.

### 9. Strongly Type `PrismaService._tenantClient`
- **Context**: `PrismaService._tenantClient` is currently typed as `any` because dynamic Prisma Client extension return types (`$extends`) are deeply nested and parameterized.
- **Checklist Item**: Define a precise return type alias or derive via Prisma client return types to eliminate the `any` type on `_tenantClient`.

### 10. Provision Staging and Production Role Passwords via AWS SSM / Secrets Manager
- **Context**: Database role passwords for `progresseye_app`, `progresseye_ro`, and `progresseye_owner` are excluded from migrations and repository tracking. CI uses throwaway workflow environment variables.
- **Checklist Item**: In staging and production environments, retrieve database role credentials from AWS Systems Manager (SSM) Parameter Store or AWS Secrets Manager. Execute `ALTER ROLE ... WITH PASSWORD` after `prisma migrate deploy` completes. Incorporate this step into the owner deployment checklist.

### 11. Durable Database Sink for Platform-Level IP-Block and Security Events
- **Context**: In Phase 12a, IP-level rate-limiting and anti-abuse blocks are emitted to Pino structured logs using HMAC-pseudonymized IP hashes. Because `audit_logs` requires a non-null `school_id` and is strictly partitioned by tenant under PostgreSQL RLS, IP-block events currently have no durable database record.
- **Checklist Item**: Once `platform_audit_logs` (Item 7) is provisioned, route global IP-block events, anonymous brute-force telemetry, and cross-tenant security alerts into `platform_audit_logs` alongside Pino structured logs.

### 12. Web /api Rewrite and Set-Cookie Header Pass-Through Verification
- **Status**: UNVERIFIED for staging (`TODO-REAL-DATA-COOKIE-REWRITE`).
- **Context**: Under the single-origin architecture, the web frontend proxies API requests via a `/api` rewrite (`https://staging.progresseye.com/api/*` -> backend API). In Phase 12a, refresh tokens are set via `Set-Cookie: pe_refresh_token=...; Path=/api/v1/auth; HttpOnly; SameSite=Lax`.
- **Checklist Item**: During staging deployment smoke tests, verify that Next.js reverse proxy rewrites forward the upstream `Set-Cookie` response headers back to the browser client and that subsequent browser requests to `/api/v1/auth/refresh` correctly relay the `Cookie` header upstream to the API server without stripping or domain mismatches.

### 13. Replace Substring Pattern Matching for Weak Keys with Entropy and Diversity Check
- **Context**: In Phase 12a, `src/config/env.schema.ts` checks production secrets (`AUTH_JWT_SECRET`, `AUTH_GRACE_ENC_KEY`, `AUTH_LOG_HMAC_SECRET`) using minimum length guards and a blacklist of substring patterns (e.g. `'dev-jwt-secret'`, `'default'`, `'secret'`, `'123456'`).
- **Rationale**: Substring pattern matching is inherently brittle, easily bypassed by minor permutations (e.g. `'s3cret'`, `'dev_jwt_secret'`), and provides a false sense of security.
- **Checklist Item**: Replace substring blacklist checks with a formal Shannon entropy metric (e.g. minimum 3.5 bits/char) or cryptographic character-set diversity and minimum random byte validation (e.g. min 32 hex/base64 random characters, rejected if low-entropy character repetitions are detected).

### 14. Scheduled Cleanup Cron Job for Expired Account Lifecycle Tokens
- **Context**: In Phase 12b-1, `password_reset_tokens` (1h TTL) and `email_verification_tokens` (24h TTL) store single-use lifecycle tokens. When users request new tokens or redeem existing ones, previous tokens are marked with `used_at = CURRENT_TIMESTAMP(3)`. Over time, expired and consumed rows accumulate in these tables.
- **Checklist Item**:
  - Implement a daily scheduled BullMQ cron worker (`auth-token-pruner`) that executes:
    `DELETE FROM password_reset_tokens WHERE (expires_at < NOW() - INTERVAL '7 days') OR (used_at IS NOT NULL AND used_at < NOW() - INTERVAL '7 days');`
    `DELETE FROM email_verification_tokens WHERE (expires_at < NOW() - INTERVAL '7 days') OR (used_at IS NOT NULL AND used_at < NOW() - INTERVAL '7 days');`
  - Ensure the pruner operates under appropriate maintenance roles (`progresseye_owner`) or tenant-scoped batches to prune safely without table lock contention.
  - **Note on Permissions**: The purge job does not exist yet. In Phase 12b-1, `progresseye_app` is granted `SELECT, INSERT, UPDATE` only. When this purge job is implemented, grant `DELETE` on `password_reset_tokens` and `email_verification_tokens` to the designated maintenance/app role in that migration.

### 15. Web Reset and Email Verification URL Fragment Handling (Phase 14)
- **Context**: In Phase 12b-1, account lifecycle links place tokens exclusively in the URL fragment (`/auth/reset-password#token=<compoundToken>` and `/auth/verify-email#token=<compoundToken>`), preventing token leakage into HTTP `Referer` headers, server access logs, or browser navigation history.
- **Requirement for Web (Phase 14)**: The frontend pages for password reset and email verification must parse the token exclusively from `window.location.hash`, include it in the POST request body (`POST /api/v1/auth/reset-password` and `POST /api/v1/auth/verify-email`), and never log the token to browser console or telemetry sinks.

### 16. Post-Verification or IP-Scoped 2FA Attempt Counter
- **Context**: In Phase 12b-2, `checkAndIncrementAttemptCap` increments the per-user attempt counter (`auth:2fa:attempts:<userId>`) pre-verification before evaluating the TOTP code or recovery code.
- **Risk**: An attacker who intercepts or holds a victim's temporary `2fa_pending` token could deliberately submit 5 bogus verification requests to exhaust the victim's attempt budget, causing a 15-minute temporary lockout (Denial of Service).
- **Checklist Item**:
  - Update the 2FA verification flow to record and increment attempts only upon verification failure (post-verification increment) rather than pre-verification, or partition attempt tracking with an IP dimension (`auth:2fa:attempts:<userId>:<ipHash>`).
  - Ensure brute-force resistance remains airtight while completely eliminating the risk of a malicious actor burning a victim's attempt budget using an acquired `2fa_pending` token.

### 17. Permission Cache Invalidation Race Between Pre-Commit Eviction and Transaction Commit
- **Context**: In Phase 13a, `evictUser` and `evictUsers` run inside the `withTenant` transaction callback before commit. If an eviction failure occurs, the database transaction rolls back, preventing stale cache on Redis failures. However, an interleaving read arriving immediately after eviction but before PostgreSQL transaction commit could re-cache pre-update permissions from the database.
- **Checklist Item**:
  - Implement a dual-eviction strategy (evicting pre-commit to detect Redis failures and again post-commit via transactional event/hook), or transition to a versioned tenant permission cache key (e.g. `auth:perm:<schoolId>:<userId>:<permVersion>` where the user's `permission_version` counter is atomically bumped in PostgreSQL upon role assignment/mutation).

### 18. Explicit 503 Service Unavailable on Cache Eviction Failure
- **Context**: In Phase 13a, when Redis is unavailable or eviction fails during a role mutation (`assignRole`, `unassignRole`, `updateRole`, `deleteRole`, `deactivateUser`), `PermissionCacheService` throws an `Error`, causing the transaction to abort and the exception filter to return HTTP 500 `InternalServerErrorException`.
- **Checklist Item**:
  - Wrap cache eviction failures or catch `RedisUnavailableException` / cache errors in the mutation flow and map them to HTTP 503 `ServiceUnavailableException` with an explicit problem detail error code (e.g. `SERVICE_UNAVAILABLE` / `CACHE_EVICTION_FAILED`).
  - Provide a clear message to clients indicating that upstream caching infrastructure is temporarily unavailable and that the mutation was aborted safely without modifying database state.

### 19. Platform Audit-Log Viewer Service & Read-Only Connection (Phase 14)
- **Context**: In Phase 13b-1, `platform_audit_logs` is provisioned as a global append-only sink where the operational database role `progresseye_app` has `GRANT INSERT` only and explicit `REVOKE SELECT, UPDATE, DELETE, TRUNCATE`. This prevents tampering and compromises of application workers from reading or modifying the platform audit trail.
- **Checklist Item**:
  - Implement a dedicated platform audit-log reader service in Phase 14 that connects via a read-only database credential (`progresseye_ro` or elevated administrative connection).
  - Provide a paginated, filterable endpoint (`GET /api/v1/platform/audit-logs`) protected by `PlatformGuard` and requiring `platform.audit.read` permission.
  - Implement field-level masking and temporal range filtering to support institutional security audits and regulatory compliance.

### 20. Investigate and Remove "forceExit": true in test/jest-e2e.json
- **Context**: In Phase 13b-1, `"forceExit": true` was added to `test/jest-e2e.json` to prevent Jest test runner process hangs after all 194 e2e tests complete.
- **Checklist Item**:
  - Run the e2e test suite with `jest --detectOpenHandles` to identify asynchronous resources or handles preventing clean Node.js process exit.
  - Audit and ensure all Fastify HTTP servers, Prisma client instances, and Redis connections (ioredis) in test setups and teardowns are closed explicitly in `afterAll` hooks (`server.closeAllConnections()`, `app.close()`, `prisma.$disconnect()`, `redis.quit()`).
  - Once all open handles are cleanly terminated across all e2e suites, remove `"forceExit": true` from `test/jest-e2e.json`.

### 21. Refusal of system-platform Slug on Tenant Authentication Endpoints (Phase 13b-2 Priority)
- **Context**: In Phase 13b-1, platform administrators reside in the system tenant (`00000000-0000-0000-0000-000000000001`, slug `system-platform`) and authenticate exclusively via `/api/v1/platform/auth/*` routes.
- **Checklist Item (To be completed first in Phase 13b-2)**:
  - Update tenant authentication endpoints (`POST /api/v1/auth/login`, `POST /api/v1/auth/forgot-password`, `POST /api/v1/auth/reset-password`, `POST /api/v1/auth/verify-email`, `POST /api/v1/auth/verify-email/resend`, and the `POST /api/v1/auth/refresh` token rotation path) to reject any request specifying the `system-platform` school slug or presenting a refresh cookie naming the system tenant.
  - Return generic responses (e.g. 401 Unauthorized for login/refresh, generic success messages for password reset / verification to prevent slug enumeration) and ensure no access or refresh tokens are ever issued for the system tenant through tenant auth endpoints.
  - Add comprehensive e2e tests asserting that requests against tenant auth routes with `schoolSlug: "system-platform"` or presenting a system tenant refresh token are consistently rejected.

### 22. Soft-Deleted Admin E2E Test State Restoration in finally Block
- **Context**: In Phase 13b-1, an e2e test was added in `test/e2e/platform-provisioning.e2e-spec.ts` asserting that soft-deleted platform administrators receive HTTP 401 Unauthorized.
- **Checklist Item**:
  - Wrap the database state mutation (`deletedAt: new Date()`) and subsequent assertions in a `try...finally` block (or handle cleanup in `afterEach`) to ensure `deletedAt` is unconditionally restored to `null` even if intermediate test assertions fail or throw unexpected errors.

### 23. Revisit List of 2FA-Required Roles at Later Phases
- **Context**: In Phase 13b-2, mandatory 2FA enrollment is derived at guard-level from sensitive permissions (`SENSITIVE_PERMISSIONS`), covering `platform_admin`, `principal`, and `accountant`.
- **Checklist Item**:
  - Revisit the list of roles and permissions mandating two-factor authentication as subsequent domain modules (e.g. examination management, student medical and counseling records, payroll) are introduced in later phases.
  - Extend `SENSITIVE_PERMISSIONS` (e.g. `finance.payment.record`, `people.student.write`, `people.staff.write`, `identity.audit.read`; `identity.user.read` was added in Phase 14c-0) when revisiting this list.
  - Evaluate whether additional administrative roles (such as `exam_coordinator` or HR personnel) should require mandatory 2FA enrollment upon joining or role assignment.

### 24. Refuse `POST /api/v1/auth/2fa/disable` for Roles Requiring 2FA
- **Context**: Users holding roles with `SENSITIVE_PERMISSIONS` are required to maintain 2FA enrollment.
- **Checklist Item**:
  - Reject `POST /api/v1/auth/2fa/disable` with HTTP 403 (`TWO_FACTOR_MANDATORY` / `ForbiddenException`) when the authenticated user's effective permissions satisfy `requiresTwoFactor(permissions)`.

### 25. Invalidate Older Pending Invites & Add Invite Revoke Route
- **Context**: In Phase 13b-2a, `school_invites` supports `revoked_at` and `tenancy.invite.revoke` is defined in the permission catalog, but no revoke HTTP route is wired yet.
- **Checklist Item**:
  - When issuing a new invite for `(school_id, email)`, automatically invalidate (`revoked_at = CURRENT_TIMESTAMP(3)`) any older pending (`used_at IS NULL AND revoked_at IS NULL`) invites for the same `(school_id, email)`.
  - Add an invite revocation endpoint guarded by `@RequirePermission("tenancy.invite.revoke")`.

### 26. Purge Job for Used/Expired `school_invites`
- **Context**: `school_invites` stores personal data (`email`, `first_name`, `last_name`) for onboarding invitations.
- **Checklist Item**:
  - Implement a scheduled purge/anonymization job for used and expired `school_invites` records according to the retention policy (`TODO-REAL-DATA`).

### 27. Move Invite Email Dispatch to Post-Commit / Outbox
- **Context**: Currently, in both `RoleService.createStaffInvite` and `PlatformSchoolService.createPrincipalInvite`, `authEmailNotificationService.sendInviteEmail(...)` is awaited **before** the database transaction commits (`withTenant` / `withPlatformTenant`). If the email send fails, the transaction rolls back cleanly (leaving no un-resendable stale invite, and re-invoking `POST /api/v1/identity/invites` or `POST /api/v1/platform/schools/:id/invites` issues a fresh invite); however, if the DB commit were to fail after SMTP delivery, an email could be sent for a rolled-back invite.
- **Checklist Item**:
  - Enqueue invite emails into `outbox_events` inside the transaction (or dispatch in a post-commit hook after transaction completion) so emails are never delivered for rolled-back transactions, while preserving idempotent resend/revoke semantics (Item 25).

### 28. Add `@Authenticated` Enabled-Features Read for All Roles (Phase 14 Sidebar)
- **Context**: `GET /api/v1/identity/features` is currently guarded by `@RequirePermission("read", "tenancy.school")`, which is not held by non-admin roles (`teacher`, `student`, `parent`, etc.). Phase 14's frontend shell/sidebar needs every authenticated user to know which optional modules are enabled for their school.
- **Checklist Item**:
  - Add an `@Authenticated("Returns enabled feature keys for the current user's school")` endpoint (e.g. `GET /api/v1/identity/features/enabled` or `GET /api/v1/auth/me` extension) returning only the active `featureKey` strings (without sensitive config) for any authenticated tenant user.

### 29. Feature Cache Eviction vs Commit Race
- **Context**: `PlatformSchoolService.toggleFeature` calls `featureCache.invalidate(schoolId)` inside the `withPlatformTenant` transaction before commit (matching Phase 13a `PermissionCacheService` semantics in Item 17). A concurrent reader hitting cache miss between `invalidate` and DB commit could temporarily re-populate Redis with the pre-commit feature set.
- **Checklist Item**:
  - Address alongside Item 17 using post-commit cache invalidation / outbox-driven eviction or short-TTL versioning.

### 30. Support Listing Inactive / Suspended Schools in Platform Admin
- **Context**: `GET /api/v1/platform/schools` runs as `progresseye_app` with `app.current_school_id = ''` under `schools_tenant_isolation` RLS, which exposes **active schools only** (`is_active = true`). Consequently, `isActive` on returned rows is currently always `true` and `is_active = false` schools are hidden.
- **Checklist Item**:
  - When school suspension/deactivation (`is_active = false`) is implemented, add a platform-scoped `SECURITY DEFINER` function or RLS clause so `platform_admin` can list and reactivate inactive schools.

### 31. Tie Bootstrap Platform Permissions to `permissions.catalog.ts`
- **Context**: `scripts/bootstrap-platform-admin.ts` currently defines `PLATFORM_PERMISSIONS` inline for fresh-DB bootstrap before NestJS runtime starts. If a new `platform.*` permission is added to `src/modules/identity/domain/permissions.catalog.ts`, the bootstrap script could drift.
- **Checklist Item**:
  - Derive `PLATFORM_PERMISSIONS` in `scripts/bootstrap-platform-admin.ts` directly from `permissions.catalog.ts` or add a unit test asserting exact equality between the two sets.

### 32. Document Migration `20261111000000` Platform Permission Seeding Dependency
- **Context**: Migration `20261111000000_platform_provisioning_and_system_tenant/migration.sql` seeds only `platform.invite.create` into `permissions` in SQL, relying on `scripts/bootstrap-platform-admin.ts` and runtime `RoleService.seedGlobalPermissions()` to upsert the remaining `platform.*` permissions (`platform.school.create`, `platform.school.read`, `platform.school.update`, `platform.plan.manage`) and grant them to `platform_admin`.
- **Checklist Item**:
  - Keep this dependency documented in ops/runbooks (do not edit already-applied migrations); if a future migration adds new `platform.*` permissions, seed them in SQL or ensure `bootstrap-platform-admin.ts` + `seedGlobalPermissions()` remain the single source of truth.

### 33. Review `schools_tenant_isolation` Unset-Context Behavior in Phase 20
- **Context**: `schools_tenant_isolation` currently permits `progresseye_app` to read active schools (`is_active = true`) when `app.current_school_id` is unset (`''`).
- **Checklist Item**:
  - Review in Phase 20 whether `schools` should require an explicit platform-scoped session variable or `SECURITY DEFINER` helper instead of allowing unset `app.current_school_id = ''` to read active rows.

### 34. Remove or Exclude Empty `"Function"` Component Schema in OpenAPI
- **Context**: `openapi/openapi.json` (`components.schemas`) currently contains an empty `"Function": { "type": "object", "properties": {} }` schema emitted by NestJS Swagger reflection.
- **Checklist Item**:
  - Identify the decorator/type emitting `"Function"` in Swagger metadata and either fix its type annotation or exclude it during OpenAPI generation.

### 35. Unify `/auth/refresh` `detail` Strings to Prevent State Leakage
- **Context**: `AuthService.refresh` currently throws `401 UNAUTHORIZED` with distinct `detail` strings (`"Invalid refresh token"`, `"Session revoked due to token reuse detection"`, `"Refresh token has expired"`, `"Account is inactive"`), which leaks the failure reason that the no-sub-codes decision meant to hide.
- **Checklist Item**:
  - Review in Phase 20 and unify `/auth/refresh` `401` `detail` messages (do not change now).

### 36. Compute Dynamic Remaining Redis TTL for `Retry-After` on Abuse-Prevention Limits
- **Context**: `ProblemExceptionFilter` currently sets a constant `Retry-After: 900` header on `429` responses from `AbusePreventionService` (when no `Retry-After` header is already set).
- **Checklist Item**:
  - Return the remaining Redis key TTL from `AbusePreventionService` so `Retry-After` reflects the actual remaining cooldown seconds instead of constant `900`.

### 37. Gate `blockedPermissions` Behind `identity.role.read` on Assign/Invite
- **Context**: `RoleService.assignRole` and `RoleService.createStaffInvite` include `blockedPermissions` (from the target role's permission set) on `403 PRIVILEGE_ESCALATION_PREVENTED`.
- **Checklist Item**:
  - Consider omitting `blockedPermissions` on `assignRole` and `createStaffInvite` unless the actor holds `identity.role.read`.

### 38. Narrow `FOR UPDATE` Row Lock in RBAC Mutations to Admin-Role Holders Only
- **Context**: `RoleService.updateRole`, `deleteRole`, and `unassignRole` currently lock all active `users` rows in the school (`SELECT id FROM users WHERE school_id = ... AND is_active = true ORDER BY id FOR UPDATE`) inside `withTenant` to guard against last-admin removal. Under high concurrency, locking every active user row can block concurrent logins/user updates in the school.
- **Checklist Item**:
  - Restrict the `FOR UPDATE` lock to users holding admin-equivalent roles (or serialize via a school-level advisory lock / dedicated admin-count lock row) once admin role resolution is unified.

### 39. Logging Policy Note (`pinoHttp` `redact` vs Response Body Non-Logging)
- **Context**: `src/app.module.ts` configures `pinoHttp` with explicit request-body `redact` paths (`req.headers.authorization`, `req.headers.cookie`, `req.body.password`, etc.) and omits a custom `serializers` override so `pino-http` uses its default metadata-only serializers (logging method/url/headers/statusCode, never response bodies). Request body `redact` entries only take effect if request bodies are logged.
- **Checklist Item**:
  - Keep response body logging disabled across `pinoHttp` and interceptors, and periodically verify no custom `serializers.res` or interceptor logs `res.body` or raw DTO payloads.

### 40. Timing Parity Between Existing-User and New-Invite Paths on `POST /api/v1/identity/invites`
- **Context**: `RoleService.createStaffInvite` returns an identical JSON body (`{ email, expiresAt, message }`) for existing users and new invitations, but skips `schoolInvite.create` and email dispatch when the user already exists, leaving an observable timing difference.
- **Checklist Item**:
  - Once BACKLOG 27 moves invite email dispatch to an outbox/queue inside the transaction (or add dummy DB/crypto work if strict timing parity is required for admin-only `tenancy.invite.create`), bring latency of both branches closer together.

### 41. Add Pending Invites List Endpoint for Revocation UI (Depends on Anti-Enumeration Invite Response)
- **Context**: `POST /api/v1/identity/invites` no longer returns `invite.id` in the creation response to preserve non-enumeration across existing vs new accounts. When implementing BACKLOG 25 (`tenancy.invite.revoke`), admins will need a way to discover pending invite IDs.
- **Checklist Item**:
  - Add a paginated pending-invites list endpoint (e.g., `GET /api/v1/identity/invites`) guarded by `tenancy.invite.read` (or equivalent) before wiring the invite revocation workflow.

### 42. Platform Principal Invites List Endpoint Needed for Future Invite Revocation
- **Context**: `POST /api/v1/platform/schools/:id/invites` now returns the unified `{ email, expiresAt, message }` shape across existing-user and new-invite branches and no longer exposes `invite.id` in the creation response.
- **Checklist Item**:
  - Add a platform pending-principal-invites list endpoint before wiring any future platform principal-invite revocation UI.

### 43. Timing Parity Between Existing-User and New-Invite Paths on `POST /api/v1/platform/schools/:id/invites`
- **Context**: `PlatformSchoolService.createPrincipalInvite` returns the identical response payload and message for existing users and new invitations, but skips `schoolInvite.create` and email dispatch when the target email already belongs to an active user in the school, leaving an observable latency difference.
- **Checklist Item**:
  - Equalize branch work (or move email dispatch to an async outbox after commit) if strict timing parity is required for platform admins.

### 44. Do Not Dereference `school_features.config.webhookUrl` Without SSRF Egress Protection
- **Context**: `featureConfigSchema.webhookUrl` now enforces `https://`, caps length at 255 characters, and rejects loopback/private/link-local/internal hosts and IP literals at input validation time (`FEATURE_CATALOG` Phase 14d-0). Currently no API service, queue, or BullMQ worker reads or calls `webhookUrl`.
- **Checklist Item**:
  - **Hard Security Warning:** Before any future worker or HTTP client dereferences `webhookUrl`, implement DNS resolution IP verification (pin resolved public IP at connect time / block private CIDR answers after DNS lookup to prevent DNS rebinding) and outbound network egress restrictions; never `fetch(webhookUrl)` directly from application servers.

### 45. Audit Strategy for Cross-Tenant Read Operations (`GET /platform/schools` `features`)
- **Context**: `PlatformSchoolService.listSchools` invokes `PrismaService.withPlatformTenant` per returned school (bounded `limit <= 100`) with `{ skipAudit: true }` so listing 20–100 schools does not emit up to 100 `PLATFORM_SCHOOL_FEATURES_READ` rows into `platform_audit_logs` per page view.
- **Checklist Item**:
  - If compliance later mandates read auditing on school feature inspection, emit one request-level `PLATFORM_SCHOOL_LIST_READ` summary event (with page/count metadata) rather than N per-school `platform_audit_logs` rows.

### 46. Copy Sections and Subject Links into a New Academic Year
- **Context**: In Phase 15a, schools create academic years, sections, and section-subject links manually (or year by year). When rolling over to a new academic year, principals will want to clone existing sections and subject assignments into the target year.
- **Checklist Item**:
  - Add an endpoint and UI action (e.g., `POST /api/v1/academic/years/:targetYearId/copy-structure`) that copies sections (`classId`, `name`, `capacity`, optional `classTeacherUserId`) and `section_subjects` from a source academic year into the target year inside a single `withTenant` transaction, skipping or rejecting conflicts cleanly and auditing the bulk copy.

### 47. Replace `bitnamilegacy/minio` CI Image with Maintained Digest-Pinned Image
- **Context**: In Phase 15b, the CI workflow uses `bitnamilegacy/minio` for local S3-compatible object storage tests.
- **Checklist Item**:
  - Replace `bitnamilegacy/minio` in `.github/workflows/ci.yml` with a maintained MinIO (or compatible S3) image pinned by immutable SHA-256 digest.

### 48. Split Large People E2E Tests into Focused Specs
- **Context**: In Phase 15b, `test/people.e2e-spec.ts` covers staff, students, guardians, enrollments, parent requests, and photo pipelines in a single large file.
- **Checklist Item**:
  - Split `test/people.e2e-spec.ts` into smaller focused e2e spec files per sub-domain so failures isolate quickly.

### 49. Measure Response Timing for Matching vs Non-Matching Parent Requests
- **Context**: `POST /api/v1/people/parent-requests` returns identical response shapes for matching and non-matching student records, but timing parity has not yet been quantitatively benchmarked.
- **Checklist Item**:
  - Measure p50/p95/p99 response timing for matching vs non-matching parent connection requests and equalize work if a statistically significant timing oracle exists.

### 50. Bulk Teacher Login Creation (Follow-up to Staff Bulk Import)
- **Context**: In Phase 15c, staff bulk import creates `staff_profiles` records only (no `users` accounts and no invite emails sent). Teachers cannot be assigned as class teachers or subject teachers on sections until they have an active `users` login with the `teacher` role.
- **Checklist Item**:
  - Add an explicit opt-in bulk staff-invite / teacher-login provisioning flow (throttled and audited) so imported teachers can receive onboarding invites in bulk.

### 51. Link Existing User Account to an Imported Staff Profile
- **Context**: In Phase 16a, imported `staff_profiles` rows are linked to `users` only when the staff invitation carries `staffProfileId` (name-based linking was removed). There is currently no endpoint or UI action to link an existing active `users` account to an unlinked `staff_profiles` row after onboarding.
- **Checklist Item**:
  - Add an audited admin endpoint (and UI control) to associate an existing unlinked `staff_profiles` record with an existing `users` account in the same school, checking that neither side is already linked.

### 52. Asynchronous Worker Export for Large Attendance Reports
- **Context**: In Phase 16b, `GET /api/v1/attendance/reports/export` generates monthly CSV/XLSX exports synchronously for a school or section. For very large multi-month or multi-thousand-student exports, synchronous generation can exceed HTTP request timeouts or memory budgets.
- **Checklist Item**:
  - Move large attendance exports to an asynchronous BullMQ worker job (`attendance-export`) that streams CSV/XLSX into private S3 storage and serves a short-lived signed download URL, matching the Phase 15c export pattern.

### 53. Half-Day Attendance Rules (Phase 16 Deferred Scope)
- **Context**: Half-day attendance rules were part of the Phase 16 scope but were deferred and not built in Phase 16. Currently `attendance_records.status` supports `present`, `absent`, `late`, and `leave` as full-day or per-period statuses without half-day weighting or half-day cutoff configuration.
- **Checklist Item**:
  - Define per-school half-day configuration (morning/afternoon cutoff or period-threshold rule) and optional `half_day` status/weighting in `attendance_records` and monthly summary/report calculations, with full RLS, audit logging, and OpenAPI/Orval contract sync.

### 54. School Holiday Calendar for Attendance & Timetable Calculations
- **Context**: In Phase 16b, attendance report percentages (`presentCount / totalMarkedDays`) currently count marked days only because no school holiday or non-instructional day calendar exists.
- **Checklist Item**:
  - Add a tenant-scoped `school_holidays` calendar (public holidays, term breaks, weekend/working-day overrides) so attendance marking, substitution checks, and monthly attendance percentages distinguish scheduled instructional days from declared holidays and unmarked days.

### 55. Key Hall Ticket PDF Rate Limit by User Rather Than IP
- **Context**: `GET /api/v1/assessment/exams/:examId/hall-tickets/pdf` uses `@Throttle({ default: { limit: 10, ttl: 60000 } })`, which currently falls back to the default IP-based tracker (`ThrottlerGuard`). Behind shared school or family NAT/Wi-Fi IPs, one user's requests can exhaust another user's quota.
- **Checklist Item**:
  - Key the hall ticket PDF rate limit by authenticated `userId` (falling back to IP only when unauthenticated) using a user-scoped throttler guard or Redis rate-limit key.

### 56. Bounded Enqueue Timeout for BullMQ Queue Producers When Redis Is Unreachable
- **Context**: `ReportCardQueueService.enqueueGenerateReportCards` (and other BullMQ queue producers such as photo processing and bulk import) uses default ioredis/BullMQ retry behaviour, which can hang instead of failing promptly when Redis is unreachable.
- **Checklist Item**:
  - Configure a bounded enqueue timeout (and `enableOfflineQueue: false` / fast-fail `maxRetriesPerRequest` on producer queues) across `ReportCardQueueService`, `PhotoQueueService`, and `ImportQueueService` so an unreachable Redis immediately fails the request and marks the job `failed`.












