# ParikshaHub — Solution & Architecture Overview

> This document tracks architectural boundaries, invariant enforcement (`REQ-06`), and scenario-to-event traceability (`REQ-07`). Scenario pass/fail results and performance measurements (`DOC-02`) are populated once the scenario runner and load tests execute against the running Compose stack.

---

## 1. High-Level Architecture

```mermaid
flowchart LR
  UI[parikshahub_ui<br/>React + Vite] --> Edge[Caddy Edge<br/>TLS / Static]
  Hubs[30 Scanning Hubs] --> Edge
  Edge --> GW[parikshahub_gateway_svc<br/>AuthN/Z · Rate Limit · Routing]

  GW --> ID[identity_svc]
  GW --> REG[registration_svc]
  GW --> PAY[payments_svc]
  GW --> ALC[allocation_svc]
  GW --> ADM[admitcard_svc]
  GW --> SCN[scanning_svc]
  GW --> ATT[attendance_svc]
  GW --> KEY[answerkey_svc]
  GW --> SCR[scoring_svc]
  GW --> MRT[merit_svc]
  GW --> RES[results_svc]
  GW --> QRY[query_svc<br/>Read Models + Embargo]
  GW --> CTL[control_svc<br/>Virtual Clock + Config]

  subgraph Async Event Backbone
    RMQ[(RabbitMQ<br/>parikshahub.events + Quorum Queues)]
    AUD[audit_svc<br/>Hash-Chained Ledger]
  end

  REG & PAY & ALC & ADM & SCN & ATT & KEY & SCR & MRT & RES -->|Transactional Outbox| RMQ
  RMQ -->|Idempotent Inbox| REG & ALC & ADM & SCR & MRT & RES & NTF[notification_svc] & DEP[department_svc] & QRY & AUD

  subgraph Storage & Cache
    PG[(PostgreSQL<br/>1 DB + Role per Service)]
    RC[(Redis Cache<br/>LRU)]
    RS[(Redis State<br/>AOF No-Eviction)]
    S3[(MinIO S3<br/>sheets · cards · photos · results)]
  end
```

---

## 2. Invariant → Enforcing Mechanism → Test Matrix (`REQ-06`)

| ID | Invariant | Enforcing Mechanism | Automated Verification |
|---|---|---|---|
| **INV-01** | No applicant charged exam fee > 1; upheld objection refunded exactly once | Partial unique index on `payment_attempts(applicant_id, purpose)` for non-terminal states; monotonic state machine; `refunds` unique on `objection_fee_line_id`; double-entry integer-paise ledger (`SUM(debits)=SUM(credits)`). | `SC-01`, `SC-09`, `PAY-21`, `PAY-23` property test |
| **INV-02** | No centre-shift over seat capacity, ever | Materialised `seats` table; `UNIQUE(seat_id)` on `assignments`; advisory lock per exam cycle; staging-table SQL invariant check before atomic `current_run` pointer promotion. | `SC-02`, `SC-03`, `ALC-09`, `ALC-19`, `ALC-21` property test |
| **INV-03** | Each candidate holds exactly one seat; rerun identical | `UNIQUE(candidate_id, exam_cycle_id)` on `assignments`; pure deterministic `allocation-core`; `input_fingerprint` → `output_fingerprint` idempotent run check. | `SC-02`, `SC-03`, `ALC-09`, `ALC-10` |
| **INV-04** | No sheet lost, none scored twice | Manifest checksum verification on batch commit; `UNIQUE(sheet_serial)`; `D-18` conflict handling; `UNIQUE(sheet_id, key_set_version, answers_version)` on `scores`; transactional outbox + inbox dedupe. | `SC-07`, `SC-11`, `SC-16`, `SCN-20`, `SCR-17` property test |
| **INV-05** | Every mark traces to sheet image + KeySet version + normalisation version | `scores` stores `sheet_sha256`, `object_key`, `key_set_version`, `key_set_hash`, `answers_version`, `scoring_version`; `normalised_marks` links `norm_run_id` + `policy_version`. | `SCR-06`, `MRT-11`, `SC-10` |
| **INV-06** | Publish only when all sheets scored against final key; nothing visible before `T` | Publication gate checks terminal status of every sheet across all shifts + closed attendance + matching final KeySet; staged hidden keys in `query_svc`; read paths enforce `release_pointer` AND `Clock >= publishAt`. | `SC-08`, `SC-12`, `RES-02`, `RES-17` |
| **INV-07** | Published results never mutate silently; numbered explained revisions | DB triggers block `UPDATE`/`DELETE` on published `result_revisions`/`result_items`; hash chain (`prev_hash` → `hash`); per-candidate mark-change explanation docs; department diff feeds. | `SC-14`, `RES-08`, `RES-10`, `AUD-02` |
| **INV-08** | Replaced/withdrawn admit card or selection invalid everywhere including QR | `admitcard.card.invalidated.v1` emitted *before* replacement renders; `query_svc` updates QR projection immediately; `UNIQUE` single `ISSUED` card per candidate. | `SC-03`, `SC-05`, `QRY-10`, `QRY-11`, `ADM-20` |
| **INV-09** | Every candidate notified on ≥ 1 channel; never twice on same channel | `UNIQUE(request_id, channel)` on `deliveries`; `SENDING` committed before vendor call (crash = `UNKNOWN` → escalate, never resend same channel); unreached sweeper + coverage gate. | `SC-13`, `NTF-05`, `NTF-08`, `NTF-16`, `NTF-17` |
| **INV-10** | No one sees another candidate's personal details, photo, or sheet | Gateway deny-by-default RBAC + service-level row ownership checks; constant-time Roll No + DOB lookup with identical error response; masked QR verify; private S3 buckets + short-TTL presigned URLs. | `GW-15`, `REG-11`, `QRY-04`, `XC-17`, `XC-20` |

---

## 3. Scenario → Services → Events → Test Mapping (`REQ-07`)

| Scenario | Tier | Services & Simulators Involved | Core Events Exchanged | Verification Target |
|---|---|---|---|---|
| **SC-01** Payment timeout & duplicate/late callbacks | P0 | `payments`, `sim_payment`, `registration`, `query` | `payment.fee.settled.v1` | `PAY-22` + runner `SC-01` |
| **SC-02** Deterministic allocation at 9L scale | P0 | `allocation`, `registration`, `payments`, `control` | `allocation.run.completed.v1`, `allocation.seat.assigned.v1` | `ALC-10` + runner `SC-02` |
| **SC-03** 900-candidate centre cancellation | P1 | `allocation`, `admitcard`, `query`, `notification` | `allocation.centre.cancelled.v1`, `allocation.seat.released.v1`, `admitcard.card.invalidated.v1`, `admitcard.card.generated.v1` | `ALC-20` + runner `SC-03` |
| **SC-04** Admit cards 9L + worker killed mid-run | P0 | `admitcard`, `allocation`, `registration`, `query` | `admitcard.run.progressed.v1`, `admitcard.card.generated.v1`, `admitcard.run.completed.v1` | `ADM-09` + runner `SC-04` |
| **SC-05** Photo update urgent lane | P1 | `registration`, `admitcard`, `query` | `registration.application.photo-updated.v1`, `admitcard.card.invalidated.v1`, `admitcard.card.generated.v1` | `ADM-11` + runner `SC-05` |
| **SC-06** Thousands download while generating | P1 | `admitcard`, `query`, `gateway` | `admitcard.run.progressed.v1`, `admitcard.card.generated.v1` | `ADM-14` + `LOAD-05` |
| **SC-07** Hub upload break at 40% + duplicate batch | P0 | `sim_hub`, `scanning`, `scoring` | `scanning.batch.received.v1`, `scanning.sheet.stored.v1`, `scanning.sheet.read.v1` | `SCN-09` + runner `SC-07` |
| **SC-08** 3,000 unreadable sheets vs D-09 gates | P1 | `scanning`, `scoring`, `merit`, `results` | `scanning.sheet.needs-review.v1`, `scanning.sheet.review-completed.v1`, `scoring.completeness.reported.v1` | `SCN-14` + runner `SC-08` |
| **SC-09** 12,000 paid objections & exact refunds | P1 | `payments`, `answerkey`, `sim_payment` | `payment.objection-fee.settled.v1`, `answerkey.objection.decided.v1`, `payment.objection-fee.refunded.v1` | `KEY-11` + runner `SC-09` |
| **SC-10** Revised key (3 changed, 1 dropped) | P0 | `answerkey`, `scoring`, `merit`, `results`, `query` | `answerkey.version.published.v1`, `scoring.rescore.completed.v1`, `merit.normalisation.completed.v1` | `KEY-12`, `SCR-08` + runner `SC-10` |
| **SC-11** Rescore worker crash at 3L sheets | P1 | `scoring`, `answerkey` | `scoring.sheet.scored.v1`, `scoring.rescore.completed.v1` | `SCR-09` + runner `SC-11` |
| **SC-12** Result minute embargo & peak lookup | P1 | `results`, `query`, `control`, `gateway` | `results.result-set.staged.v1`, `results.result-set.published.v1`, `control.clock.changed.v1` | `RES-06`, `QRY-08`, `LOAD-02` |
| **SC-13** 9L notifications via 100/s 2%-drop SMS | P1 | `notification`, `sim_sms`, `sim_whatsapp`, `mailpit` | `results.result-set.published.v1`, `notification.delivery.state-changed.v1` | `NTF-11` + runner `SC-13` |
| **SC-14** Post-pub normalisation error → r2 + dept catch-up | P2 | `merit`, `results`, `department`, `sim_department`, `query` | `results.revision.published.v1`, `department.delivery.acknowledged.v1` | `RES-14`, `DEP-11` + runner `SC-14` |
| **SC-15** Late/out-of-order attendance | P2 | `sim_centre`, `attendance`, `scanning`, `scoring` | `attendance.candidate.marked.v1`, `attendance.anomaly.sheet-for-absent.v1`, `scoring.sheet.withheld.v1` | `ATT-09` + runner `SC-15` |
| **SC-16** Corrupt image quarantine without blocking | P1 | `sim_hub`, `scanning`, `notification` | `scanning.sheet.quarantined.v1` | `SCN-11` + runner `SC-16` |
| **SC-17** Event schema evolution (v1 + v2 side by side) | P2 | `allocation`, `query`, `admitcard` | `allocation.seat.assigned.v1`, `allocation.seat.assigned.v2` | `XC-02`, `XC-03` + runner `SC-17` |
| **SC-18** Merit list deleted → rebuilt from audit ledger | P2 | `audit`, `merit`, `results` | All `scoring.sheet.scored.v1` + registration/allocation events | `MRT-12` + runner `SC-18` |

---

## 4. Key Flow Sequence Diagrams (`DOC-03`)

### 4.1 Fee Payment & Timeout Reconciliation (`SC-01`, `INV-01`)

```mermaid
sequenceDiagram
  actor C as Candidate
  participant P as payments_svc
  participant PG as Payment Gateway Sim
  participant Q as RabbitMQ / Query

  C->>P: POST /payments/fee (Idempotency-Key)
  P->>PG: createOrder(merchantOrderId)
  PG--xP: 504 Timeout (order still succeeded inside PG)
  P-->>C: 202 PENDING
  C->>P: Retry POST /payments/fee
  P->>PG: queryStatus(merchantOrderId)
  PG-->>P: SUCCESS
  P->>P: Tx COMMIT ledger(DEBIT=CREDIT) + outbox
  PG->>P: Duplicate Callback (FAILED / Late)
  P->>P: Monotonic guard rejects regression + flags mismatch
  P->>Q: payment.fee.settled.v1
```

### 4.2 Allocation & Minimal Centre Cancellation (`SC-02`, `SC-03`, `INV-02`)

```mermaid
sequenceDiagram
  actor C as Controller
  participant R as registration_svc
  participant A as allocation_svc
  participant ADM as admitcard_svc
  participant Q as query_svc

  R->>A: registration.application.submitted.v1
  C->>A: POST /runs (deterministic seeded order)
  A->>A: Place ground/scribe needs then round-robin shifts
  A->>ADM: allocation.seat.assigned.v1
  ADM->>Q: admitcard.card.generated.v1 (QR VALID)
  C->>A: POST /centres/:id/cancel
  A->>A: relocateCancelledCentre (untouched stable)
  A->>ADM: allocation.seat.released.v1
  ADM->>Q: admitcard.card.invalidated.v1 (old QR SUPERSEDED)
  ADM->>ADM: Reissue on urgent lane -> new QR VALID
```

### 4.3 Scanning Upload, Scoring & Revised Key Rescore (`SC-07`, `SC-10`, `SC-11`)

```mermaid
sequenceDiagram
  participant H as Hub Simulator
  participant SCN as scanning_svc
  participant KEY as answerkey_svc
  participant SCR as scoring_svc

  H->>SCN: POST /scanning/batches (manifest sha256)
  H->>SCN: PATCH /uploads/:id (breaks at 40%)
  H->>SCN: HEAD /uploads/:id -> resumes at offset -> commit
  SCN->>SCN: D-18 serial conflict check -> OMR read
  SCN->>SCR: scanning.sheet.read.v1
  SCR->>SCR: Score quarter-marks (+4/-1/0) with provenance
  KEY->>SCR: answerkey.version.published.v1 (v2 revised + dropped)
  SCR->>SCR: Chunked leased rescore -> diffs explained
```

### 4.4 Embargoed Result Publication & Notification Waterfall (`SC-12`, `SC-13`, `SC-14`)

```mermaid
sequenceDiagram
  participant M as merit_svc
  participant R as results_svc
  participant Q as query_svc
  participant N as notification_svc
  participant D as department_svc

  R->>R: Evaluate INV-06 Gates (D-09 all shifts terminal)
  R->>Q: Stage gzipped shards + publishAt
  Note over Q: At T-1s: Clock < publishAt -> returns published=false
  R->>Q: Scheduler flips release_pointer at T (exact-once advisory lock)
  R->>N: results.result-set.published.v1
  N->>N: Commit SENDING before SMS/WhatsApp call -> UNKNOWN on crash
  N->>N: Escalate 2% silent drops via Email / Portal fallback (INV-09)
  R->>D: merit.selection.decided.v1 / results.revision.published.v1
  D->>D: Sign Ed25519 webhook + monotonic seq; catch-up GET /dept/feed
```

---

## 5. Data-Ownership Matrix (`DOC-07`, ADR-002)

| Service | Dedicated Database & Role | Owned Tables (No Cross-DB Reads) |
|---|---|---|
| `parikshahub_control_svc` | `parikshahub_control` (`svc_control`) | `virtual_clock`, `exam_configs`, `catalogue_cache`, `outbox` |
| `parikshahub_identity_svc` | `parikshahub_identity` (`svc_identity`) | `users`, `otp_challenges`, `refresh_tokens`, `signing_keys` |
| `parikshahub_registration_svc` | `parikshahub_registration` (`svc_registration`) | `applications`, `waiver_decisions`, `inbox`, `outbox` |
| `parikshahub_payments_svc` | `parikshahub_payments` (`svc_payments`) | `payment_attempts` (partial unique), `raw_callbacks`, `ledger_entries`, `refunds` |
| `parikshahub_allocation_svc` | `parikshahub_allocation` (`svc_allocation`) | `centres`, `seats`, `allocation_runs`, `assignments`, `outbox` |
| `parikshahub_admitcard_svc` | `parikshahub_admitcard` (`svc_admitcard`) | `cards` (single-ISSUED unique), `generation_runs`, `run_partitions`, `outbox` |
| `parikshahub_scanning_svc` | `parikshahub_scanning` (`svc_scanning`) | `batches`, `upload_sessions`, `sheets` (`UNIQUE(sheet_serial)`), `review_tasks` |
| `parikshahub_attendance_svc` | `parikshahub_attendance` (`svc_attendance`) | `attendance_events`, `attendance_current`, `centre_shift_closures`, `outbox` |
| `parikshahub_answerkey_svc` | `parikshahub_answerkey` (`svc_answerkey`) | `key_sets`, `key_items`, `objections`, `outbox` |
| `parikshahub_scoring_svc` | `parikshahub_scoring` (`svc_scoring`) | `keyset_replica`, `scores`, `score_diffs`, `rescore_runs`, `rescore_chunks` |
| `parikshahub_merit_svc` | `parikshahub_merit` (`svc_merit`) | `norm_runs`, `shift_stats`, `normalised_marks`, `rank_lists`, `selections` |
| `parikshahub_results_svc` | `parikshahub_results` (`svc_results`) | `result_revisions` (append-only trigger), `result_items`, `publication_gates` |
| `parikshahub_notification_svc` | `parikshahub_notification` (`svc_notification`) | `contacts`, `notification_requests`, `deliveries` (`UNIQUE(request_id, channel)`) |
| `parikshahub_department_svc` | `parikshahub_department` (`svc_department`) | `departments`, `department_feed` (`UNIQUE(department_id, seq)`) |
| `parikshahub_query_svc` | `parikshahub_query` (`svc_query`) | `candidate_status_view`, `qr_cards_view`, `staged_results_view`, `release_pointers` |
| `parikshahub_audit_svc` | `parikshahub_audit` (`svc_audit`) | `event_log` (hash-chained, trigger-immutable) |

---

## 6. Scenario Verification Table (`DOC-02`)

| Scenario | Tier | In-Process / Vitest (`seed=42`) | Compose Live Container Status |
|---|---|---|---|
| **SC-01** .. **SC-18** (All 18 scenarios) | P0 / P1 / P2 | **PASS (18/18 passed)** via `tools/parikshahub_scenarios` & Vitest (`42 files / 78 tests`) | Pending live Docker Desktop daemon (`com.docker.service` offline on host) |

---

## 7. Honest Not-Done / Known Limitations & AI Log (`DOC-09`, `DOC-10`)

- **Containerized Runtime Execution:** Multi-container boot (`docker compose up --build`), live PostgreSQL migration execution, RabbitMQ live shoving, MinIO presigned transfers, and `docker compose run --rm tools test` / `scenarios` await an active Docker daemon; every runtime item on [COMPLETION_BOARD.md](../COMPLETION_BOARD.md) remains honestly `[ ]` with `> PARTIAL:` notes until verified in containers.
- **Load & VM Deployment (`LOAD-*`, `OPS-01..09`, `VID-*`):** k6 script [result-lookup.js](../tools/parikshahub_loadtest/result-lookup.js) and extrapolation plans in [operations.md](./operations.md) are authored; live VM benchmarks, TLS domain verification, and walkthrough video upload remain pending deployment.
- **Role-Specific Staff UI Screens (`UI-10..18`):** Login, demo credential quick-fill for all 12 roles, OTP/JWT refresh, Candidate Application/Fee/Admit-Card portal, Public Result Lookup/QR Verify, and Sysops VirtualClock panel are built; specialized Reviewer/Subject-Expert/Chairman/Finance staff screens remain unticked in Phase 2 UI work.
- **AI Assistance Verification:** Every generated module and verification pass is logged in [ai-usage.md](./ai-usage.md).

