# Security, Privacy, Assumptions & Threat Model (`REQ-10`, `REQ-11`, `REQ-12`, `DOC-08`)

---

## 1. PII Inventory & Data Classification (`REQ-10`)

| Data Field | Classification | Owner Service | Authorized Viewers | Protection & Retention |
|---|---|---|---|---|
| `fullName` | Confidential PII | `registration_svc` | Candidate (own), Controller/Helpdesk (masked in logs) | Encrypted at rest (DB/S3), redacted from Pino logs, deleted/archived 180d post-cycle |
| `dob` (`YYYY-MM-DD`) | Sensitive PII | `registration_svc` | Candidate (own), `query_svc` (`sha256Hex` hash only) | Public lookup stores salted/hashed DOB digest only (`constantTimeEqual`); omitted from QR verify (`D-20`) |
| `email`, `mobile` | Contact PII | `registration_svc`, `identity_svc`, `notification_svc` | Candidate (own), `notification_svc` | Masked/redacted in `PII_REDACT_PATHS`; OTPs stored hashed with attempt lockouts |
| Candidate Photo (`photos/*`) | Biometric / Identity PII | `registration_svc`, `admitcard_svc` | Candidate (own), Gate verifier on admit card PDF | Private S3 bucket (`photos`); short-TTL presigned PUT/GET URLs; public listing disabled |
| OMR Sheet Scan (`sheets/*`) | Exam Integrity Artifact | `scanning_svc` | Reviewers (lease-gated), Scanning Ops | Private S3 bucket with SHA-256 checksum & object versioning (`SC-07`, `SC-16`) |
| `rollNo`, Result Rank | Restricted Exam Data | `registration_svc`, `merit_svc`, `query_svc` | Public only at/after `T` with matching DOB; Departments see own selected candidates (`D-20`) | Staged hidden in `query_svc`; gated by `release_pointer` + `Clock >= publishAt` |

---

## 2. Assumptions Log ("What We'd Do Differently With Real Data") (`REQ-11`)

1. **Identity & Aadhaar/KYC:** Seeded mobile/email OTP + Dev Inbox replaces live SMS OTP & DigiLocker/eKYC verification. Real deployment requires TRAI DLT-registered OTP templates and KMS-backed key rotation.
2. **Payment Gateway:** `parikshahub_sim_payment_svc` models timeouts, duplicate webhooks, and status disagreement deterministically. Production swaps `HttpPaymentGatewayAdapter` to signed bank/UPI aggregator APIs with TLS mutual auth.
3. **OMR Optical Recognition:** Synthetic OMR sheets encode structured bubble confidence payloads (`OMR1`); production pairs `scanning_svc` with calibrated OpenCV / GPU optical bubble mark workers while preserving identical manifest/HEAD-PATCH/D-18 conflict semantics.
4. **Notification Vendors & Costs:** Simulated SMS (100/s, 2% silent drop), WhatsApp (delayed receipts, opt-in), and Mailpit SMTP stand in for multi-vendor telecom trunks and automated DND scrubbing.
5. **Single-VM Compose vs Managed Cloud:** Local Compose isolates 16 databases inside one PostgreSQL cluster; real exam cycles should place `registration`, `payments`, and `scoring` on separate tuned managed instances with PgBouncer and read replicas (`docs/operations.md`).

---

## 3. STRIDE Threat Model (`REQ-12`)

| Surface | Threat (STRIDE) | Mitigation Implemented | Verification |
|---|---|---|---|
| **Edge Gateway (`parikshahub_gateway_svc`)** | Spoofing / Elevation of Privilege | Deny-by-default `ROUTE_POLICIES`, Ed25519 JWKS signature & `iss`/`aud`/`exp` verification, refresh-token reuse family revocation (`ID-04`), Zod input validation (`XC-18`) | `gateway.test.ts`, `identity.test.ts`, `XC-17` |
| **Hub Resumable Upload (`/api/hub/scanning`)** | Tampering / Repudiation / DoS | Per-hub `x-hub-token`, declared manifest item size + SHA-256 check on commit, `D-18` never overwrites an existing `sheet_serial`, corrupt images quarantined cleanly (`SC-16`), 64 MB edge cap | `scanning.test.ts`, `SC-07`, `SC-16` |
| **Department Webhooks (`parikshahub_department_svc`)** | Spoofing / Tampering / Replay | Ed25519 signature over `${timestamp}.${seq}.${sha256(body)}`, `X-ParikshaHub-Key-Id` JWKS rotation, ±5m timestamp window, gap-free `seq` + idempotent `deliveryId` | `department.test.ts`, `docs/events.md` |
| **Public Result Lookup (`/api/public/results/lookup`)** | Information Disclosure / Enumeration | Embargo check (`release_pointer` + `Clock`), `constantTimeEqual` on dummy hash even when Roll No misses, identical `404` for unknown roll or wrong DOB (`INV-10`), `ratelimit` token bucket (`PKG-21`) | `query.test.ts`, `SC-12`, `ratelimit.test.ts` |
| **QR Verification (`/v/:token`)** | Tampering / Stale Credential Use | Offline Ed25519 verify + live lookup against `qr_cards_view`; `admitcard.card.invalidated.v1` flips `SUPERSEDED`/`WITHDRAWN` immediately (`INV-08`); no DOB or photo returned | `admitcard.test.ts`, `query.test.ts`, `SC-05` |

---

## 4. Index of ADRs & Cross-Cutting Controls (`DOC-08`)

- **ADRs (`ADR-001`..`ADR-013`):** [docs/adr/README.md](./adr/README.md)
- **Solution & Invariant Matrix (`INV-01`..`10`):** [docs/solution.md](./solution.md)
- **Operations & Runbooks:** [docs/operations.md](./operations.md)
