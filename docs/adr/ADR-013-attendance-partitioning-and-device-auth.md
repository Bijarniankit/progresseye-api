# ADR-013: Attendance Partitioning and Biometric Device HMAC Authentication

- **Status**: Accepted
- **Date**: 2026-12-24
- **Phase**: 16 (Attendance & Device Integration)

## Context

1. Attendance records grow linearly with `(students * school_days)` and are queried predominantly by date range and school. Unbounded single-table growth degrades index locality and archival/retention performance.
2. Schools with biometric or RFID attendance devices require machine-to-machine ingestion without interactive user sessions, with zero-downtime key rotation and replay protection.

## Decision

1. **Monthly Range Partitioning (`attendance_records`)**:
   - `attendance_records` is partitioned by `RANGE (attendance_date)` using monthly child partitions (`attendance_records_YYYY_MM`), plus a `DEFAULT` partition safety net only for unexpected out-of-window writes while a scheduled BullMQ maintenance job ensures future monthly partitions exist ahead of time.
   - Every partition inherits `ENABLE` and `FORCE ROW LEVEL SECURITY` via the parent partitioned table's RLS policies (`school_id = NULLIF(current_setting('app.current_school_id', true), '')::uuid`) and composite `(school_id, ...)` foreign keys.
   - Each school configures a single authoritative `attendance_mode` (`daily` | `period`); in `period` mode, daily summary status is derived from Period 1.

2. **Device HMAC Authentication**:
   - Each `attendance_device` stores an encrypted/hashed primary secret and an optional secondary secret to support zero-downtime dual-key rotation.
   - Requests include device ID, timestamp, and HMAC-SHA256 signature over the canonical payload (`METHOD + PATH + TIMESTAMP + BODY_SHA256`).
   - Signatures are verified in constant time against active secrets, timestamps outside a ±5 minute replay window are rejected (`401`), and punches are idempotent on `(school_id, device_id, idempotency_key)` / `(school_id, student_id, attendance_date, period_id)`.
