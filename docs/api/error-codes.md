# ProgressEye API Error Codes (`ProblemDetails`) Contract

All API errors are serialized as RFC 9457 `application/problem+json` (`ProblemDetailsDto` in `openapi/openapi.json`).
`ProblemExceptionFilter` only preserves `code` values that belong to the server-side `ErrorCode` enum (`src/common/errors/error-codes.enum.ts`); any exception without an explicit `ErrorCode` (or with an unrecognized string) falls back to the status-based `ErrorCode`.

**Contract rule on `detail`:** Human-readable `detail` strings are **not** part of the API contract and may be reworded at any time. The web UI must **never** match on `detail`; branch only on `status`, `code`, `invalidParams`, and `blockedPermissions`.

---

## 1. Web-Mapped `ErrorCode` Table (Before & After Phase 14-0b)

All HTTP status codes remain **unchanged** from pre-14-0b behavior.

| `ErrorCode` | HTTP Status | Before 14-0b `code` | After 14-0b `code` | Throw Site(s) (`Class.method`) | Web UI Action |
| :--- | :---: | :--- | :--- | :--- | :--- |
| `TWO_FACTOR_PENDING` | `403` | `FORBIDDEN` | `TWO_FACTOR_PENDING` | `JwtAuthGuard.canActivate` (`2fa_pending`, `platform_2fa_pending`) | Route to 2FA challenge screen (`/2fa/verify`) |
| `TWO_FACTOR_REQUIRED` | `403` | `FORBIDDEN` | `TWO_FACTOR_REQUIRED` | `PoliciesGuard.canActivate` (un-enrolled sensitive role); `JwtAuthGuard.canActivate` (`2fa_setup_pending`, `platform_2fa_setup_pending`) | Route to mandatory 2FA setup/enrollment flow |
| `PASSWORD_CHANGE_REQUIRED` | `403` | `FORBIDDEN` | `PASSWORD_CHANGE_REQUIRED` | `JwtAuthGuard.canActivate` (`pwd_change_pending`, `platform_pwd_change_pending`) | Route to forced first-login password change screen |
| `FEATURE_DISABLED` | `403` | `FORBIDDEN` | `FEATURE_DISABLED` | `FeatureFlagsGuard.canActivate` | Hide/disable module UI and show feature-unavailable state |
| `FORBIDDEN_INSUFFICIENT_PERMISSIONS` | `403` | `FORBIDDEN` | `FORBIDDEN_INSUFFICIENT_PERMISSIONS` | `PoliciesGuard.canActivate` | Show permission-denied / access-denied view (403) |
| `CANNOT_REMOVE_LAST_ADMIN` | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `RoleService.updateRole`, `RoleService.deleteRole`, `RoleService.unassignRole`, `RoleService.deactivateUser` | Show last-admin protection banner in Role Designer / Users |
| `PRIVILEGE_ESCALATION_PREVENTED` | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.createRole`, `RoleService.cloneRole`, `RoleService.updateRole`, `RoleService.assignRole`, `RoleService.createStaffInvite` | Show anti-escalation error; highlight `blockedPermissions` if present |
| `PLATFORM_PERMISSION_FORBIDDEN` | `403` | `FORBIDDEN` | `PLATFORM_PERMISSION_FORBIDDEN` | `RoleService.createRole`, `RoleService.updateRole` | Show error that `platform.*` permissions are reserved for platform admins |
| `CANNOT_SELF_ASSIGN_ROLE` | `403` | `FORBIDDEN` | `CANNOT_SELF_ASSIGN_ROLE` | `RoleService.assignRole` | Show self-assignment prohibition message |
| `SYSTEM_ROLE_IMMUTABLE` | `403` | `FORBIDDEN` | `SYSTEM_ROLE_IMMUTABLE` | `RoleService.updateRole`, `RoleService.deleteRole` | Show built-in system role immutable message |
| `SPAM_VERIFICATION_FAILED` | `400` | `SPAM_VERIFICATION_FAILED` | `SPAM_VERIFICATION_FAILED` | `SpamVerificationService.verifyToken` | Prompt user to retry Turnstile verification |
| `VALIDATION_ERROR` | `400` | `VALIDATION_ERROR` | `VALIDATION_ERROR` | `ZodValidationPipe.transform` & `BadRequestException` without explicit `ErrorCode` | Render field errors from `invalidParams` or generic error |
| `BAD_REQUEST` | `400` | `BAD_REQUEST` | `BAD_REQUEST` | `ProblemExceptionFilter.statusCodeToErrorCode` fallback | Treat identically to `VALIDATION_ERROR` |
| `UNAUTHORIZED` | `401` | `UNAUTHORIZED` | `UNAUTHORIZED` | `JwtAuthGuard.canActivate`, `PlatformGuard.canActivate` (inactive/soft-deleted or revoked-session platform admin), `AuthService.*`, `PlatformAuthService.*`, `AbusePreventionService.checkPreLogin` | On `/auth/refresh` or `PlatformGuard` `401`: treat as session loss & redirect to login. On login / 2FA challenge: show invalid credentials or lockout notice. |
| `FORBIDDEN` | `403` | `FORBIDDEN` | `FORBIDDEN` | `ProblemExceptionFilter.statusCodeToErrorCode` fallback (`AuthService.validateOrigin` CSRF mismatch, `RoleService.createStaffInvite` forbidden role, `JwtAuthGuard.canActivate` unknown scope, `PlatformGuard.canActivate` revoked `platform_admin` role or tenant token) | On `/auth/refresh` or `/auth/logout`: **do not** treat as session loss (CSRF mismatch). In platform console from `PlatformGuard`: sign out. Otherwise show access denied. |
| `NOT_FOUND` | `404` | `NOT_FOUND` | `NOT_FOUND` | `ProblemExceptionFilter.statusCodeToErrorCode` fallback (`RoleService.*`, `AuthService.*`, `PlatformSchoolService.*`) | Show not-found state |
| `CONFLICT` | `409` | `CONFLICT` | `CONFLICT` | `ProblemExceptionFilter.statusCodeToErrorCode` fallback (`PlatformSchoolService.provisionSchool`, `RoleService.updateRole`, `AcademicService.*`) | Show conflict / stale-edit reload message (e.g., duplicate slug, duplicate academic structure, or concurrent edit) |
| `STRUCTURE_IN_USE` | `409` | — | `STRUCTURE_IN_USE` | `AcademicService.deleteAcademicYear`, `AcademicService.deleteClass`, `AcademicService.deleteSection`, `AcademicService.deleteSubject` | Show inline error naming the blocking dependency or active status |
| `MARKS_LOCKED` | `409` | — | `MARKS_LOCKED` | `AssessmentService.saveSubjectMarks` | Show locked-marks notice; direct to Principal unlock or moderation request |
| `RESULTS_NOT_PUBLISHED` | `409` | — | `RESULTS_NOT_PUBLISHED` | `AssessmentService.getExamClassResults`, `AssessmentService.raiseDispute` | Hide unpublished results or show revision notice |
| `UNPROCESSABLE_ENTITY` | `422` | `UNPROCESSABLE_ENTITY` | `UNPROCESSABLE_ENTITY` | `ProblemExceptionFilter.extractErrorMetadata` (`UnprocessableEntityException`) | Show validation/entity error |
| `PAYLOAD_TOO_LARGE` | `413` | `PAYLOAD_TOO_LARGE` | `PAYLOAD_TOO_LARGE` | `ProblemExceptionFilter.extractErrorMetadata` (body size `> 16 kB`) | Show payload-too-large message |
| `RATE_LIMIT_EXCEEDED` | `429` | `RATE_LIMIT_EXCEEDED` | `RATE_LIMIT_EXCEEDED` | `ThrottlerGuard`, `AbusePreventionService.*` per-IP / endpoint rate limits | Respect `Retry-After` header and show cooldown message |
| `INTERNAL_SERVER_ERROR` | `500` | `INTERNAL_SERVER_ERROR` | `INTERNAL_SERVER_ERROR` | `ProblemExceptionFilter.extractErrorMetadata` (unhandled exceptions) | Show generic retryable error with `traceId` |
| `SERVICE_UNAVAILABLE` | `503` | `SERVICE_UNAVAILABLE` | `SERVICE_UNAVAILABLE` | `HealthController.getReady`, `AbusePreventionService.assertRedisAvailable` | Show temporary service unavailability |

---

## 2. Routes Where `response.code` Changes (Committed Snapshot Routes)

| Route | Status | Before 14-0b `code` | After 14-0b `code` | Throw Site (`Class.method`) |
| :--- | :---: | :--- | :--- | :--- |
| Any `@RequireFeature` route (when feature disabled) | `403` | `FORBIDDEN` | `FEATURE_DISABLED` | `FeatureFlagsGuard.canActivate` |
| Any non-exempt `@Authenticated` / `@RequirePermission` route (when sensitive-role user lacks 2FA) | `403` | `FORBIDDEN` | `TWO_FACTOR_REQUIRED` | `PoliciesGuard.canActivate` |
| Any `@RequirePermission` route (when user lacks required permission) | `403` | `FORBIDDEN` | `FORBIDDEN_INSUFFICIENT_PERMISSIONS` | `PoliciesGuard.canActivate` |
| Any `JwtAuthGuard`-protected route with `2fa_pending` or `platform_2fa_pending` token | `403` | `FORBIDDEN` | `TWO_FACTOR_PENDING` | `JwtAuthGuard.canActivate` |
| Any `JwtAuthGuard`-protected route (except `/api/v1/auth/2fa/setup`, `/api/v1/auth/2fa/enable`) with `2fa_setup_pending` or `platform_2fa_setup_pending` token | `403` | `FORBIDDEN` | `TWO_FACTOR_REQUIRED` | `JwtAuthGuard.canActivate` |
| Any `JwtAuthGuard`-protected route with `pwd_change_pending` or `platform_pwd_change_pending` token | `403` | `FORBIDDEN` | `PASSWORD_CHANGE_REQUIRED` | `JwtAuthGuard.canActivate` |
| `POST /api/v1/identity/roles` (on `platform.*` permission) | `403` | `FORBIDDEN` | `PLATFORM_PERMISSION_FORBIDDEN` | `RoleService.createRole` |
| `POST /api/v1/identity/roles` (on missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.createRole` |
| `POST /api/v1/identity/roles/:id/clone` (on missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.cloneRole` |
| `PUT /api/v1/identity/roles/:id` (built-in system role) | `403` | `FORBIDDEN` | `SYSTEM_ROLE_IMMUTABLE` | `RoleService.updateRole` |
| `PUT /api/v1/identity/roles/:id` (self-role edit on custom role) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.updateRole` |
| `PUT /api/v1/identity/roles/:id` (on `platform.*` permission) | `403` | `FORBIDDEN` | `PLATFORM_PERMISSION_FORBIDDEN` | `RoleService.updateRole` |
| `PUT /api/v1/identity/roles/:id` (on missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.updateRole` |
| `PUT /api/v1/identity/roles/:id` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `RoleService.updateRole` |
| `DELETE /api/v1/identity/roles/:id` (built-in system role) | `403` | `FORBIDDEN` | `SYSTEM_ROLE_IMMUTABLE` | `RoleService.deleteRole` |
| `DELETE /api/v1/identity/roles/:id` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `RoleService.deleteRole` |
| `POST /api/v1/identity/roles/assign` (self-assignment) | `403` | `FORBIDDEN` | `CANNOT_SELF_ASSIGN_ROLE` | `RoleService.assignRole` |
| `POST /api/v1/identity/roles/assign` (missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.assignRole` |
| `POST /api/v1/identity/roles/unassign` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `RoleService.unassignRole` |
| `POST /api/v1/identity/users/:id/deactivate` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `RoleService.deactivateUser` |
| `POST /api/v1/identity/invites` (target role has permission missing from actor) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `RoleService.createStaffInvite` |

---

## 3. Platform Console & Platform 2FA Token Behavior

- Challenge, setup, and first-login routes (`/api/v1/platform/auth/first-login-password`, `/api/v1/platform/auth/2fa/setup`, `/api/v1/platform/auth/2fa/enable`, `/api/v1/platform/auth/2fa/verify`) are `@Public()` and bypass `JwtAuthGuard`; `PlatformAuthService` validates `platform_pwd_change_pending`, `platform_2fa_setup_pending`, and `platform_2fa_pending` directly.
- When a bootstrapped or password-reset platform admin logs in with `mustChangePassword = true`, `POST /api/v1/platform/auth/login` returns a 15-minute `platform_pwd_change_pending` token; after `POST /api/v1/platform/auth/first-login-password` validates policy/strength/breach rules, clears `mustChangePassword`, and revokes prior sessions, it transitions to `platform_2fa_setup_pending` or `platform_2fa_pending` (no `platform` access token is issued before both password change and 2FA complete).
- If a `platform_pwd_change_pending` token is presented to any `JwtAuthGuard`-protected route, `JwtAuthGuard.canActivate` rejects it with **`403` `PASSWORD_CHANGE_REQUIRED`**; if presented to platform 2FA routes, `PlatformAuthService` rejects it with **`401` `UNAUTHORIZED`**.
- If a `platform_2fa_pending` token is presented to any `JwtAuthGuard`-protected route (tenant or platform, e.g. `GET /api/v1/platform/schools` or `GET /api/v1/auth/me`), `JwtAuthGuard.canActivate` rejects it **before** `PlatformGuard` runs with **`403` `TWO_FACTOR_PENDING`**.
- If a `platform_2fa_setup_pending` token is presented to any `JwtAuthGuard`-protected route, `JwtAuthGuard.canActivate` rejects it with **`403` `TWO_FACTOR_REQUIRED`**.
- **`PlatformGuard` vs `PoliciesGuard` in the platform console:**
  - `401 UNAUTHORIZED` or `403 FORBIDDEN` from `PlatformGuard.canActivate` (inactive/soft-deleted admin, revoked session, or revoked `platform_admin` role) means the platform console must **sign out** and redirect to platform login.
  - `403 FORBIDDEN_INSUFFICIENT_PERMISSIONS` from `PoliciesGuard.canActivate` means the user is still authenticated, so show the **access-denied view** instead of signing out.
- **Platform 2FA attempt lockout:** `PlatformAuthService.verify2Fa` returns **`401 UNAUTHORIZED`** (`"Too many failed attempts. Try again later."`) with **no** `Retry-After` header when the 5-attempt TOTP cap is exceeded.

---

## 4. Payload Details & Special Headers

### `VALIDATION_ERROR` vs `BAD_REQUEST`
- `BadRequestException` (including `ZodValidationPipe.transform` schema failures) returns `code: "VALIDATION_ERROR"` unless an explicit `ErrorCode` (such as `SPAM_VERIFICATION_FAILED` or `CANNOT_REMOVE_LAST_ADMIN`) is passed in the exception payload.
- `BAD_REQUEST` is only emitted by `ProblemExceptionFilter.statusCodeToErrorCode` if a `400` exception bypasses the `BAD_REQUEST` branch. **The web UI should map `BAD_REQUEST` and `VALIDATION_ERROR` identically** as client input/business-rule validation errors.
- When `ZodValidationPipe` rejects a payload, `ProblemDetails.invalidParams` is populated with:
  ```json
  [
    { "name": "email", "reason": "Invalid email address" }
  ]
  ```
  Each entry has `{ name: string; reason: string }` (field path joined by `.`, and Zod issue message).

### `PRIVILEGE_ESCALATION_PREVENTED` (`blockedPermissions`)
- For `RoleService.createRole` and `RoleService.updateRole`, `ProblemDetails.blockedPermissions?: string[]` lists the permission codes from the actor's own submitted `permissionCodes` that the actor does not hold.
- For `RoleService.cloneRole`, `RoleService.assignRole`, and `RoleService.createStaffInvite`, `ProblemDetails.blockedPermissions?: string[]` lists the permission codes from the **target role's permission set** that the actor does not hold (zero information about other users or tenants; accepted for these endpoints since callers already hold `identity.role.create`, `identity.role.assign`, or `tenancy.invite.create` — see `BACKLOG.md` Item 37 if gating behind `identity.role.read` is desired later).
- `blockedPermissions` is filtered strictly to valid codes in `PERMISSIONS_CATALOG`, deduplicated, and capped at 50 entries (invented/non-catalog strings are never echoed back).
- `platform.*` permission assignment to a tenant role is split into its own code: `PLATFORM_PERMISSION_FORBIDDEN` (`403`).

### `Retry-After` Header (`429 RATE_LIMIT_EXCEEDED`)
- Responses with HTTP status `429` (`RATE_LIMIT_EXCEEDED`) carry a `Retry-After` header:
  - **`@nestjs/throttler` (`ThrottlerGuard`):** sets `Retry-After` from `THROTTLE_TTL` (default `60000` ms = `60` seconds); `ProblemExceptionFilter` preserves that header when already present.
  - **`AbusePreventionService` per-IP / endpoint rate limits:** throws `429` without a header, and `ProblemExceptionFilter` sets the constant `Retry-After: 900`, matching `AbusePreventionService`'s real 15-minute (`900`s) Redis window.
- **Note on login account+IP lockout:** `AbusePreventionService.checkPreLogin` pair lockout (5 failed attempts for a `(schoolId, email, ip)` tuple) intentionally returns a generic non-enumerating **`401` `UNAUTHORIZED`** **without** `Retry-After`, whereas the 20-attempt per-IP limit returns **`429` `RATE_LIMIT_EXCEEDED`** with `Retry-After: 900`.

### `/auth/refresh` & `/auth/logout` Session Loss vs CSRF
- Any **`401 UNAUTHORIZED`** from `POST /api/v1/auth/refresh` (expired, revoked, invalid, or family-reuse-revoked refresh token) is treated by the web UI as **session loss** (clear local auth state and redirect to login). Distinct refresh failure sub-codes are intentionally not exposed to avoid leaking session state.
- **`403 FORBIDDEN`** from `POST /api/v1/auth/refresh` or `POST /api/v1/auth/logout` (CSRF origin mismatch in `AuthService.validateOrigin`) must **not** be treated as session loss.
