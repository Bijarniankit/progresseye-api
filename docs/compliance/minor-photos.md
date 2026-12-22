# Minor Student Photos — Compliance & Legal Review Note (Phase 15b -> Phase 20)

Student profile photos are personal data of minors and require legal review prior to pilot/production launch in **Phase 20 (Hardening and Pilot Launch)**:

1. **Verifiable Parental / Guardian Consent**: Confirm school-tenant onboarding terms and in-app consent notices cover collection, storage, and display of student photographs under applicable data protection law (e.g., DPDP Act, GDPR-K / COPPA where applicable).
2. **Retention & Deletion Policy**: Define retention timelines for graduated, transferred, or withdrawn students and ensure hard deletion of S3/MinIO photo objects (`photoKey`, `photoThumbKey`) on student erasure or retention expiry.
3. **Access & Technical Safeguards (Implemented in Phase 15b)**:
   - Private object storage bucket only (no public bucket ACLs).
   - Presigned `POST` upload capped at 5 MB and JPEG/PNG/WebP only; worker validates magic bytes and dimensions via `sharp` and strips EXIF/location metadata.
   - Short-lived signed read URLs (`120s` TTL) issued only after identical tenant + role scoping checks (`parent` linked children only, `student` self only, `teacher` assigned sections only); signed URLs are never stored in PostgreSQL or logged.
