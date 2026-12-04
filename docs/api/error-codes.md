# ProgressEye API Error Codes (`ProblemDetails`) Contract

All API errors are serialized as RFC 9457 `application/problem+json` (`ProblemDetailsDto` in `openapi/openapi.json`).
`ProblemExceptionFilter` only preserves `code` values that belong to the server-side `ErrorCode` enum (`src/common/errors/error-codes.enum.ts`); any exception without an explicit `ErrorCode` (or with an unrecognized string) falls back to the status-based `ErrorCode`.

---

## 1. Web-Mapped `ErrorCode` Table (Before & After Phase 14-0b)

All HTTP status codes remain **unchanged** from pre-14-0b behavior.

| `ErrorCode` | HTTP Status | Before 14-0b `code` | After 14-0b `code` | Throw Site(s) (`file:line`) | Web UI Action |
| :--- | :---: | :--- | :--- | :--- | :--- |
| `TWO_FACTOR_PENDING` | `403` | `FORBIDDEN` | `TWO_FACTOR_PENDING` | `src/modules/identity/http/guards/jwt-auth.guard.ts:44` (`2fa_pending`, `platform_2fa_pending`) | Route to 2FA challenge screen (`/2fa/verify`) |
| `TWO_FACTOR_REQUIRED` | `403` | `FORBIDDEN` | `TWO_FACTOR_REQUIRED` | `src/common/guards/policies.guard.ts:98` (un-enrolled sensitive role); `src/modules/identity/http/guards/jwt-auth.guard.ts:59` (`2fa_setup_pending`, `platform_2fa_setup_pending`) | Route to mandatory 2FA setup/enrollment flow |
| `PASSWORD_CHANGE_REQUIRED` | `403` | `FORBIDDEN` | `PASSWORD_CHANGE_REQUIRED` | `src/modules/identity/http/guards/jwt-auth.guard.ts:51` (`pwd_change_pending`) | Route to forced first-login password change screen |
| `FEATURE_DISABLED` | `403` | `FORBIDDEN` | `FEATURE_DISABLED` | `src/common/guards/feature-flags.guard.ts:70` | Hide/disable module UI and show feature-unavailable state |
| `FORBIDDEN_INSUFFICIENT_PERMISSIONS` | `403` | `FORBIDDEN` | `FORBIDDEN_INSUFFICIENT_PERMISSIONS` | `src/common/guards/policies.guard.ts:136` | Show permission-denied state (403) |
| `CANNOT_REMOVE_LAST_ADMIN` | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `src/modules/identity/application/role.service.ts:507, 608, 752, 812` | Show last-admin protection banner in Role Designer / Users |
| `PRIVILEGE_ESCALATION_PREVENTED` | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `src/modules/identity/application/role.service.ts:349, 431, 466, 483, 672, 965` | Show anti-escalation error; highlight `blockedPermissions` if present |
| `PLATFORM_PERMISSION_FORBIDDEN` | `403` | `FORBIDDEN` | `PLATFORM_PERMISSION_FORBIDDEN` | `src/modules/identity/application/role.service.ts:340, 474` | Show error that `platform.*` permissions are reserved for platform admins |
| `CANNOT_SELF_ASSIGN_ROLE` | `403` | `FORBIDDEN` | `CANNOT_SELF_ASSIGN_ROLE` | `src/modules/identity/application/role.service.ts:657` | Show self-assignment prohibition message |
| `SYSTEM_ROLE_IMMUTABLE` | `403` | `FORBIDDEN` | `SYSTEM_ROLE_IMMUTABLE` | `src/modules/identity/application/role.service.ts:453, 598` | Show built-in system role immutable message |
| `SPAM_VERIFICATION_FAILED` | `400` | `SPAM_VERIFICATION_FAILED` | `SPAM_VERIFICATION_FAILED` | `src/modules/public/domain/anti-abuse/spam-verification.service.ts:59, 70, 98, 114, 130` | Prompt user to retry Turnstile verification |
| `VALIDATION_ERROR` | `400` | `VALIDATION_ERROR` | `VALIDATION_ERROR` | `src/common/pipes/zod-validation.pipe.ts:16` & `BadRequestException` without explicit `ErrorCode` | Render field errors from `invalidParams` or `detail` |
| `BAD_REQUEST` | `400` | `BAD_REQUEST` | `BAD_REQUEST` | Status fallback in `ProblemExceptionFilter.statusCodeToErrorCode` | Treat identically to `VALIDATION_ERROR` (display `detail`) |
| `UNAUTHORIZED` | `401` | `UNAUTHORIZED` | `UNAUTHORIZED` | `JwtAuthGuard`, `PlatformGuard:68,76` (inactive/soft-deleted or revoked-session platform admin), `AuthService`, `PlatformAuthService` | On `/auth/refresh` or `PlatformGuard` `401`: treat as session loss & redirect to login (or platform login). On login: show invalid credentials. |
| `FORBIDDEN` | `403` | `FORBIDDEN` | `FORBIDDEN` | Status fallback for generic `ForbiddenException`, incl. `PlatformGuard:72` (revoked `platform_admin` role) | Show generic access denied; in platform console on revoked `platform_admin` role, clear session / show access revoked screen. |
| `NOT_FOUND` | `404` | `NOT_FOUND` | `NOT_FOUND` | Status fallback for `NotFoundException` | Show not-found state |
| `CONFLICT` | `409` | `CONFLICT` | `CONFLICT` | Status fallback for `ConflictException` | Show conflict message (e.g., duplicate slug) |
| `UNPROCESSABLE_ENTITY` | `422` | `UNPROCESSABLE_ENTITY` | `UNPROCESSABLE_ENTITY` | `UnprocessableEntityException` | Show validation/entity error |
| `PAYLOAD_TOO_LARGE` | `413` | `PAYLOAD_TOO_LARGE` | `PAYLOAD_TOO_LARGE` | Body size limit (`> 16 kB`) | Show payload-too-large message |
| `RATE_LIMIT_EXCEEDED` | `429` | `RATE_LIMIT_EXCEEDED` | `RATE_LIMIT_EXCEEDED` | Throttler / `AbusePreventionService` per-IP limit | Respect `Retry-After` header and show cooldown message |
| `INTERNAL_SERVER_ERROR` | `500` | `INTERNAL_SERVER_ERROR` | `INTERNAL_SERVER_ERROR` | Unhandled exceptions | Show generic retryable error with `traceId` |
| `SERVICE_UNAVAILABLE` | `503` | `SERVICE_UNAVAILABLE` | `SERVICE_UNAVAILABLE` | `HealthController`, `AbusePreventionService` Redis unavailable | Show temporary service unavailability |

---

## 2. Routes Where `response.code` Changes (Committed Snapshot Routes)

| Route | Status | Before 14-0b `code` | After 14-0b `code` | Throw Site (`file:line`) |
| :--- | :---: | :--- | :--- | :--- |
| Any `@RequireFeature` route (when feature disabled) | `403` | `FORBIDDEN` | `FEATURE_DISABLED` | `feature-flags.guard.ts:70` |
| Any non-exempt `@Authenticated` / `@RequirePermission` route (when sensitive-role user lacks 2FA) | `403` | `FORBIDDEN` | `TWO_FACTOR_REQUIRED` | `policies.guard.ts:98` |
| Any `@RequirePermission` route (when user lacks required permission) | `403` | `FORBIDDEN` | `FORBIDDEN_INSUFFICIENT_PERMISSIONS` | `policies.guard.ts:136` |
| Any `JwtAuthGuard`-protected route with `2fa_pending` or `platform_2fa_pending` token | `403` | `FORBIDDEN` | `TWO_FACTOR_PENDING` | `jwt-auth.guard.ts:44` |
| Any `JwtAuthGuard`-protected route (except `/api/v1/auth/2fa/setup`, `/api/v1/auth/2fa/enable`) with `2fa_setup_pending` or `platform_2fa_setup_pending` token | `403` | `FORBIDDEN` | `TWO_FACTOR_REQUIRED` | `jwt-auth.guard.ts:59` |
| Any `JwtAuthGuard`-protected route with `pwd_change_pending` token | `403` | `FORBIDDEN` | `PASSWORD_CHANGE_REQUIRED` | `jwt-auth.guard.ts:51` |
| `POST /api/v1/identity/roles` (on `platform.*` permission) | `403` | `FORBIDDEN` | `PLATFORM_PERMISSION_FORBIDDEN` | `role.service.ts:340` |
| `POST /api/v1/identity/roles` (on missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `role.service.ts:349` |
| `POST /api/v1/identity/roles/:id/clone` (on missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `role.service.ts:431` |
| `PUT /api/v1/identity/roles/:id` (built-in system role) | `403` | `FORBIDDEN` | `SYSTEM_ROLE_IMMUTABLE` | `role.service.ts:453` |
| `PUT /api/v1/identity/roles/:id` (self-role edit) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `role.service.ts:466` |
| `PUT /api/v1/identity/roles/:id` (on `platform.*` permission) | `403` | `FORBIDDEN` | `PLATFORM_PERMISSION_FORBIDDEN` | `role.service.ts:474` |
| `PUT /api/v1/identity/roles/:id` (on missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `role.service.ts:483` |
| `PUT /api/v1/identity/roles/:id` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `role.service.ts:507` |
| `DELETE /api/v1/identity/roles/:id` (built-in system role) | `403` | `FORBIDDEN` | `SYSTEM_ROLE_IMMUTABLE` | `role.service.ts:598` |
| `DELETE /api/v1/identity/roles/:id` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `role.service.ts:608` |
| `POST /api/v1/identity/roles/assign` (self-assignment) | `403` | `FORBIDDEN` | `CANNOT_SELF_ASSIGN_ROLE` | `role.service.ts:657` |
| `POST /api/v1/identity/roles/assign` (missing actor permission) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `role.service.ts:672` |
| `POST /api/v1/identity/roles/unassign` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `role.service.ts:752` |
| `POST /api/v1/identity/users/:id/deactivate` (last admin protection) | `400` | `VALIDATION_ERROR` | `CANNOT_REMOVE_LAST_ADMIN` | `role.service.ts:812` |
| `POST /api/v1/identity/invites` (target role has permission missing from actor) | `403` | `FORBIDDEN` | `PRIVILEGE_ESCALATION_PREVENTED` | `role.service.ts:965` |

---

## 3. Platform 2FA Token Behavior Outside Challenge/Setup Routes

- Challenge/setup routes (`/api/v1/platform/auth/2fa/setup`, `/api/v1/platform/auth/2fa/enable`, `/api/v1/platform/auth/2fa/verify`) are `@Public()` and bypass `JwtAuthGuard`; `PlatformAuthService` validates `platform_2fa_setup_pending` and `platform_2fa_pending` directly.
- If a `platform_2fa_pending` token is presented to any `JwtAuthGuard`-protected route (tenant or platform, e.g. `GET /api/v1/platform/schools` or `GET /api/v1/auth/me`), `JwtAuthGuard` rejects it **before** `PlatformGuard` runs with **`403` `TWO_FACTOR_PENDING`**.
- If a `platform_2fa_setup_pending` token is presented to any `JwtAuthGuard`-protected route, `JwtAuthGuard` rejects it with **`403` `TWO_FACTOR_REQUIRED`**.

---

## 4. Payload Details & Special Headers

### `VALIDATION_ERROR` vs `BAD_REQUEST`
- `BadRequestException` (including `ZodValidationPipe` schema failures) returns `code: "VALIDATION_ERROR"` unless an explicit `ErrorCode` (such as `SPAM_VERIFICATION_FAILED` or `CANNOT_REMOVE_LAST_ADMIN`) is passed in the exception payload.
- `BAD_REQUEST` is only emitted by the status-based fallback if a `400` exception bypasses the `BAD_REQUEST` branch. **The web UI should map `BAD_REQUEST` and `VALIDATION_ERROR` identically** as client input/business-rule validation errors.
- When `ZodValidationPipe` rejects a payload, `ProblemDetails.invalidParams` is populated with:
  ```json
  [
    { "name": "email", "reason": "Invalid email address" }
  ]
  ```
  Each entry has `{ name: string; reason: string }` (field path joined by `.`, and Zod issue message).

### `PRIVILEGE_ESCALATION_PREVENTED` (`blockedPermissions`)
- When `RoleService` rejects a role creation, clone, update, assignment, or invite because the actor lacks permissions present in the request/target role, `ProblemDetails.blockedPermissions?: string[]` lists the permission codes from the actor's own submission that the actor does not hold (zero information about other users or tenants).
- `blockedPermissions` is filtered strictly to valid codes in `PERMISSIONS_CATALOG`, deduplicated, and capped at 50 entries (invented/non-catalog strings are never echoed back).
- `platform.*` permission assignment to a tenant role is split into its own code: `PLATFORM_PERMISSION_FORBIDDEN` (`403`).

### `Retry-After` Header (`429 RATE_LIMIT_EXCEEDED`)
- Responses with HTTP status `429` (`RATE_LIMIT_EXCEEDED`) carry a `Retry-After` header:
  - **`@nestjs/throttler` (`ThrottlerGuard`):** sets `Retry-After` from `THROTTLE_TTL` (default `60000` ms = `60` seconds); `ProblemExceptionFilter` preserves that header when already present.
  - **`AbusePreventionService` per-IP / endpoint rate limits:** throws `429` without a header, and `ProblemExceptionFilter` sets the constant `Retry-After: 900`, matching `AbusePreventionService`'s real 15-minute (`900`s) Redis window.
- **Note on login account+IP lockout:** `AbusePreventionService.checkPreLogin` pair lockout (5 failed attempts for a `(schoolId, email, ip)` tuple) intentionally returns a generic non-enumerating **`401` `UNAUTHORIZED`** (`"Invalid credentials."`) **without** `Retry-After`, whereas the 20-attempt per-IP limit returns **`429` `RATE_LIMIT_EXCEEDED`** with `Retry-After: 900`.

### `/auth/refresh` Session Loss
- Any `401` (`UNAUTHORIZED`) from `POST /api/v1/auth/refresh` (expired, revoked, invalid, or family-reuse-revoked refresh token) is treated by the web UI as session loss (clear local auth state and redirect to login). Distinct refresh failure sub-codes are intentionally not exposed to avoid leaking session state.
