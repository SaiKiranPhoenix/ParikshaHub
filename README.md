# ParikshaHub

> End-to-end public examination lifecycle platform for the **Saptagiri State Recruitment Board** — built for the Algohire Technologies Full Stack Software Engineer take-home assessment.

**Status:** Wave 0 — Planning & specification (`COMPLETION_BOARD.md` created; services, infrastructure, and documentation are not yet implemented).

---

## 1. Problem Overview & Scale

ParikshaHub manages a single annual state recruitment cycle from **application → fee payment → centre allocation → admit cards → OMR sheet scanning → scoring & key objections → normalisation & merit → embargoed result publication → candidate notifications → department selection feeds**, engineered specifically to prevent last year's failures (double fee charges, overfilled centres, stale photos on admit cards, partial revised-key scoring, 3-hour result-site outage, and duplicate/dropped SMS alerts).

| Dimension | Target Scale / Constraint |
|---|---|
| Posts & Departments | ~3,200 posts across ~40 recruiting departments |
| Applicants | ~9 lakh |
| Exam Schedule & Venues | 3 shifts over 2 days · 450 centres (200–1,200 seats each) across 30 districts |
| Fees | ₹500 exam fee (or full waiver) · ₹100 per answer-key objection (refunded once if upheld) |
| Admit Card Downloads | ~9 lakh PDFs (with photo & verifiable QR) over 48 hours |
| Scanning Ingestion | 30 district hubs · ~2 lakh sheet images/night over unreliable networks |
| Paper & Scoring | 150 questions/shift (distinct paper per shift) · `+1` / `−0.25` / `0` · dropped question `+1` for all |
| Normalisation | `(raw − shift mean) ÷ shift SD × overall SD + overall mean`, rounded to 2 decimal places |
| Merit Tie-Breakers | Normalised marks (desc) → fewer wrong answers → earlier date of birth |
| Result-Day Load | ~20 lakh lookups in the first hour · ~9 lakh notifications within 30 minutes |
| Assessment Window | Sat 5 Dec 2026 10:00 IST → Sun 6 Dec 2026 23:59 IST (questions due Sat 5 Dec 20:00 IST) |

---

## 2. Core Invariants & Scenarios

Every service, worker, and simulator is designed around 10 non-negotiable invariants and 18 acceptance scenarios defined in the brief (see [COMPLETION_BOARD.md](./COMPLETION_BOARD.md) sections 29a–29b for full verification tasks):

1. **Payments & Refunds:** No applicant is charged the exam fee more than once; upheld objections are refunded exactly once.
2. **Centre Capacity:** No centre-shift is ever allocated more candidates than its seat capacity.
3. **Seat Uniqueness & Determinism:** Each candidate holds exactly one seat, and rerunning allocation on identical inputs produces the identical output.
4. **Sheet Integrity:** No answer sheet is lost or scored twice regardless of retries, broken uploads, or duplicate batch submissions.
5. **Score Provenance:** Every mark traces back to its sheet image, answer key version, and normalisation version.
6. **Publication Gate & Embargo:** Results publish only after every sheet is scored against the final key; nothing is visible before the announced minute `T`.
7. **Immutable Revisions:** Published results never mutate silently; corrections publish as numbered, explained revisions visible to candidates and affected departments.
8. **Invalidation Everywhere:** Superseded/withdrawn admit cards and selections show invalid everywhere, including QR verification.
9. **Notification Coverage:** Every candidate is notified on at least one channel, and never twice on the same channel.
10. **Privacy Isolation:** No candidate can access another candidate's personal details, photo, or answer sheet.

---

## 3. Key Conflicts & Architectural Decisions

The source brief contains competing constraints and deliberate gaps. Locked design choices are recorded in [COMPLETION_BOARD.md](./COMPLETION_BOARD.md#1-locked-decisions-change-only-through-a-new-adr):

- **9 lakh notifications in 30 min (500/s) vs. SMS 100/s & 2% silent drops:** SMS alone cannot clear 9 lakh within 30 minutes (max 1.8 lakh). Planned **channel waterfall** (Email + opted-in WhatsApp + throttled SMS) with per-channel state (`SENDING` committed before vendor call to prevent same-channel duplicates) and an unreached sweeper to escalate failed/silent-drop deliveries.
- **Exact-minute embargo vs. 20 lakh/h lookup surge:** Result sets are staged hidden, hashed, and pre-warmed in `parikshahub_query_svc` (Redis + read DB), gated by a single atomic `release_pointer` plus an injected virtual `Clock`. Lookups never call scoring, merit, or results services synchronously.
- **Scoring throughput vs. human review queue:** Readable machine-scanned sheets score immediately without waiting for the review queue. **Normalisation and publication wait** until all sheets in every shift reach a terminal state and centre-shift attendance is closed.
- **Gateway timeouts & callback/status disagreement:** Enforced via a partial unique index limiting each `(applicant, purpose)` to one non-terminal attempt, raw callback persistence + deduplication, status query as the tie-breaker for ambiguous states, and double-entry integer-paise ledger entries.
- **Exact arithmetic:** Money is stored in integer **paise** and marks in integer **quarter-marks (`×4`)**, with `decimal.js` used only in the normalisation step.
- **Reliability & Time:** Every service owns its own PostgreSQL database/role, communicates via RabbitMQ (`parikshahub.events`) using **transactional outbox + idempotent inbox**, logs events to an append-only hash-chained audit ledger (`parikshahub_audit_svc`), and reads time from a controllable `Clock` (`parikshahub_control_svc`).

---

## 4. Planned Tech Stack & Repository Layout

- **Frontend:** React, Vite, TypeScript, React Router, TanStack Query, Tailwind CSS (`apps/parikshahub_ui`)
- **Backend:** Node.js (LTS), Express 5, TypeScript (strict), Zod
- **Persistence & Caching:** PostgreSQL (one DB + least-privilege role per service, Drizzle ORM) · Redis (`redis-cache` LRU + `redis-state` AOF `noeviction`)
- **Messaging & Storage:** RabbitMQ (topic exchange, quorum queues, TTL retry + DLQ, urgent/bulk priority lanes) · MinIO (S3-compatible object storage)
- **Observability & Testing:** OpenTelemetry → Jaeger, Prometheus + Grafana, Pino JSON logs with `correlationId` · Vitest, Supertest, fast-check, k6

```text
apps/parikshahub_ui                 # Candidate, staff, department, helpdesk, sysops portals
services/parikshahub_*_svc          # 17 domain services (gateway, identity, registration, payments,
                                    # allocation, admitcard, scanning, attendance, answerkey,
                                    # scoring, merit, results, notification, department, query,
                                    # audit, control)
simulators/parikshahub_sim_*_svc    # 6 fault-injectable simulators (payment, sms, whatsapp,
                                    # hub, department, centre)
packages/@parikshahub/*             # Shared config, clock, contracts, events, outbox/inbox, marks, etc.
tools/parikshahub_scenarios         # Deterministic seeded scenario & invariant runner
tools/parikshahub_loadtest          # k6 load-test scripts
infra/                              # Docker Compose, Postgres init, RabbitMQ definitions, Caddy, Grafana
docs/                               # Solution, OpenAPI, Events, Operations, ADRs, AI usage
```

---

## 5. Setup, Testing & Operations

> **Note:** The commands below reflect the target workspace and Compose interface tracked in [COMPLETION_BOARD.md](./COMPLETION_BOARD.md) (`INF-*`, `TST-*`, `DOC-01`) and are **not yet runnable** until the corresponding Wave 0–W2 tasks are implemented.

### Planned One-Command Setup (Docker only on host)

```bash
# Start full platform (services, workers, Postgres, Redis x2, RabbitMQ, MinIO, simulators, UI, demo seed)
docker compose up --build
```

### Planned Tests, Scenario Runner & Load Test

```bash
# Run unit & integration test suites inside the tools container
docker compose run --rm tools test

# Run acceptance scenarios & invariant checks (deterministic from seed)
docker compose run --rm tools scenarios run all --seed 42 --scale small

# Run k6 result-lookup load test
docker compose run --rm tools loadtest
```

### Planned Worker Scaling & Fault Testing

```bash
# Scale stateless workers independently
docker compose up -d --scale parikshahub-scoring-worker=3
```

---

## 6. Deployment, Demo Logins & Walkthrough

- **Live Deployment URL:** *Pending Wave 2 deployment*
- **Walkthrough Video (≤ 3 min):** *Pending Wave 5 recording*
- **Demo Accounts (one per role):** *Pending `parikshahub_identity_svc` & seed implementation (`ID-06`)*

---

## 7. Deliverables & Documentation Index

| Deliverable | Target Path / Link | Status |
|---|---|---|
| Completion Board & Task Tracker | [COMPLETION_BOARD.md](./COMPLETION_BOARD.md) | Active |
| Source Code & Services | `apps/`, `services/`, `simulators/`, `packages/` | Not started |
| Solution & Architecture Document | `docs/solution.md` | Pending (`DOC-02`) |
| Derived Requirements & ADRs | `docs/requirements.md`, `docs/adr/` | Pending (`REQ-01`–`REQ-09`) |
| Public & Department OpenAPI Spec | `docs/openapi.yaml` | Pending (`DOC-04`) |
| Events & Queue Catalogue (+ webhook verification) | `docs/events.md` | Pending (`DOC-05`) |
| Operations, Capacity & Runbooks | `docs/operations.md` | Pending (`DOC-06`, `OPS-11`) |
| Dependency & AI-Usage Logs | `docs/dependencies.md`, `docs/ai-usage.md` | Pending (`REPO-08`, `DOC-09`) |
| Live URL & Walkthrough Video | Linked in Section 6 above | Pending (`OPS-04`, `VID-04`) |
