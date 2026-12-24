# ADR-012: Timetable Exclusion Constraints, Staff Linking, and Substitution Concurrency

- **Status**: Accepted
- **Date**: 2026-12-24
- **Phase**: 16a (Timetable, Leave & Substitutions)

## Context

1. Schools often import staff records before issuing portal login invitations. Timetable slots, leave requests, and substitutions must work for imported staff without active user accounts while automatically linking `staff_profiles.user_id` when a staff member later accepts an invite.
2. Timetable slots can be replaced mid-year (ending an existing slot with `effective_to` and creating a new slot starting at a later `effective_from`), so conflict checks must consider date ranges rather than only `(day_of_week, period_id)`.
3. Substitution assignments must never double-book a substitute teacher against another substitution or against their own scheduled timetable slot, including under concurrent requests or later slot edits.

## Decision

1. **Staff Profile Linking**:
   - `timetable_slots`, `teacher_leave_requests`, and `timetable_substitutions` reference `staff_profiles(school_id, id)` instead of `users(school_id, id)`.
   - `school_invites` carries an optional `staff_profile_id` with composite FK `(school_id, staff_profile_id) -> staff_profiles(school_id, id)`.
   - `SessionRepository.consumeInviteAndCreateUser` links `staff_profiles.user_id = user.id` **only** when `staffProfileId` was explicitly set on the invite by the inviter (the joiner's name input never selects a profile). If the target `staff_profiles` row is deleted or already linked at join time, the join transaction fails with `409 CONFLICT`.

2. **Database Exclusion Constraints (`btree_gist`)**:
   - `timetable_periods` enforces non-overlapping `[start_minute, end_minute)` intervals per `(school_id, academic_year_id)` where `deleted_at IS NULL`.
   - `timetable_slots` enforces non-overlapping `daterange(effective_from, effective_to, '[]')` per teacher, per room (when `room_id IS NOT NULL`), and per section for each `(school_id, day_of_week, period_id)` where `deleted_at IS NULL`.
   - `teacher_leave_requests` enforces non-overlapping `daterange(start_date, end_date, '[]')` per `(school_id, staff_profile_id)` where `status IN ('pending', 'approved')`.

3. **Canonical Lock Ordering & Substitution Integrity**:
   - Active substitutions are protected by partial unique indexes on `(school_id, slot_id, substitute_date)` and `(school_id, substitute_date, period_id, substitute_staff_id)` where `status = 'assigned'`.
   - `createSlot`, `updateSlot`, and `createSubstitution` acquire `FOR UPDATE` row locks in canonical order: `staff_profiles` (sorted by UUID) followed by `timetable_slots`.
   - Under these locks, `createSubstitution` verifies no overlapping regular slot or approved leave exists for the substitute, and `updateSlot` rejects edits that conflict with active substitutions.
   - Cancelling or revoking a leave request atomically marks linked `'assigned'` substitutions as `'cancelled'` while preserving history.
