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
