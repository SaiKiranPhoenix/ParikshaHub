# ParikshaHub — PRODUCT COMPLETION BOARD

> **ParikshaHub** is built on one rule: a government exam result must be provably pure — never wrong, never early, never silently changed.
> ParikshaHub is the platform that takes the Saptagiri State Recruitment Board exam from **application → fee → seat → admit card → scanned sheet → score → key objections → normalised merit → published result → notification → department selection**, without repeating last year.

**Source brief:** Algohire take-home, "ParikshaHub".
**Window:** Sat 5 Dec 2026 10:00 IST → Sun 6 Dec 2026 23:59 IST. Submit the last commit before the deadline.

---

## 0. HOW THE DEVELOPMENT AGENT MUST USE THIS BOARD

1. This file is the **single source of truth**. Every task is a checkbox line: `- [ ] **ID** [Tier] description`.
2. Flip `[ ]` → `[x]` **only when all of these are true**: the code exists in the repo, its automated test passes, it works when started with the one-command compose setup, and any doc it touches is updated. Never tick on intention.
3. If a task is blocked or only partly done, leave it `[ ]` and add an indented `> BLOCKED: reason` / `> PARTIAL: what is missing` line under it. Honesty is graded.
4. **Update this file in the same commit as the work.** Follow the **Mandatory Git Workflow** below — small, conventional commits (`feat(payments): ...`) on dedicated branches created from `develop`. Commit history is judged.
5. **Tiers** map to the assessment levels:
   - **[P0]** = *Minimum to be considered*. Scenarios 1, 2, 4, 7, 10. Must exist before anything else.
   - **[P1]** = *Strong*. Adds scenarios 3, 5, 9, 11, 12, 13, 16, random-sequence tests for invariants 2–4, read model surviving scoring outage, public URL, real numbers in operations doc.
   - **[P2]** = *Outstanding*. Scenarios 14, 15, 17, 18, full tracing, surviving the reviewers' own scenarios.
   - **[P3]** = Enterprise polish beyond the brief. Do last, cut first.
6. **Scope-cut rule:** never start a higher tier while a lower tier has unticked items in the same vertical slice, except documentation and deployment, which start early.
7. Do **not** add a dependency or service without a line in `docs/dependencies.md` (what, why, alternative rejected). The reviewers will ask.
8. Every AI-generated module gets a short human-review note in `docs/ai-usage.md` (what was generated, what was checked, what was changed). The author must be able to explain and modify any line live.
9. `tools/board_progress` (task REPO-12) prints % complete per section; run it before every commit.
10. Time is injected: **no service may call `Date.now()` / `new Date()` directly**. Use the shared `Clock`.
11. Money is integer **paise**. Marks are integer **quarter-marks** (×4). No floating point in money, marks, or ranking.
12. Nothing reads another service's database. Cross-service data arrives by events or by an API call.

### Mandatory Git Workflow (Agent System Instructions)

> **System instruction:** The development agent MUST follow every rule below for all Git operations in this repository. Never improvise branch names, bypass checks, or commit directly to protected branches.

1. **Branch hierarchy (`main` ← `develop` ← feature branches):**
   - `main` is the **submission/release branch**. **NEVER** commit directly to `main`, and **NEVER** create feature/task branches from `main`.
   - `develop` is the **primary integration branch**. **NEVER** implement tasks directly on `develop` (ensure `develop` exists from `main` before starting Wave 0).
   - **Every task or small batch must have its own dedicated branch created strictly from `develop`**, never from `main` and never chained off another unmerged feature branch.
2. **Task batching & branch sizing:**
   - Create one dedicated feature branch per cohesive vertical slice, service capability, or small logical batch of **4–5 small tasks (effort ~2 each)** within the same section/tier.
   - Keep branches focused and short-lived; merge promptly once verified so `develop` stays current and merge conflicts stay minimal.
3. **Branch naming convention (lowercase kebab-case with scope/board context):**
   - `feat/<section>-<short-slug>` — new features or board task batches (e.g. `feat/pkg-shared-core`, `feat/pay-idempotent-fees`)
   - `fix/<section>-<short-slug>` — bug fixes (e.g. `fix/scn-resumable-offset`)
   - `test/<section>-<short-slug>` — standalone test suites, property tests, scenario/load tests
   - `docs/<short-slug>` — standalone documentation updates
   - `chore/<short-slug>` — repo tooling, compose/infra, CI/CD, dependency maintenance
   - `hotfix/<short-slug>` — emergency fix branched from `main` only if `main` breaks after a release merge; must be merged back into **both** `main` and `develop`.
4. **Before creating a branch:**
   - Confirm working tree is clean (`git status`) so unrelated edits never leak into a new branch.
   - Switch to `develop` and fast-forward to latest (`git pull --ff-only` when tracking a remote) before running `git checkout -b <branch-name> develop`.
5. **Commit hygiene (Conventional Commits):**
   - Format: `<type>(<scope>): <imperative summary>` (`feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `ci`, `build`, `perf`), e.g. `feat(payments): enforce single active attempt index`.
   - Keep commits **atomic** — one logical change per commit; do not mix formatting sweeps or unrelated services with functional changes.
   - Update `COMPLETION_BOARD.md` (ticking `[x]` only when all criteria in Section 0 rule 2 hold) and verify `tools/board_progress` output in the **same commit** as the completed work (or final task commit before merge).
   - Review `git diff --cached` before committing to ensure zero debug leftovers, unintended edits, secrets, or generated artifacts.
6. **Pre-merge verification & merging back:**
   - Before merging any branch into `develop`: run lint, typecheck, and all unit/integration tests for affected packages/services (plus `tools/board_progress` once available).
   - If `develop` advanced while working, sync your branch with `develop` (merge `develop` into the branch or rebase your unpushed feature branch) and re-run checks before merging.
   - Merge into `develop` with `--no-ff` (`git merge --no-ff <branch-name>`) so both per-task conventional commits and feature-branch boundaries remain clear in `git log --graph`. Delete the merged feature branch locally (and remotely if pushed).
   - Promote `develop` → `main` via `--no-ff` (`chore(release): ...`) only at verified, green milestone checkpoints (e.g. end of each Wave) when `docker compose up --build` and tests pass cleanly.
7. **Forbidden Git actions (strict):**
   - **NEVER** commit secrets, API keys, `.env` files, private keys, or real PII (only `.env.example` and synthetic seed data).
   - **NEVER** commit `node_modules/`, build outputs (`dist/`), coverage dumps, local database/MinIO volumes, or generated test binaries; maintain `.gitignore` first.
   - **NEVER** run `git push --force` or rewrite commit history on `main` or `develop`.
   - **NEVER** bypass pre-commit/commit-msg hooks with `--no-verify` — fix lint, typecheck, secret-scan, or commitlint issues properly.
   - **NEVER** push after the submission deadline (**Sun 6 Dec 2026, 23:59 IST**); keep `main` green and pushed with buffer before submission.

### Suggested time budget (~36 working hours)

| Wave | Hours | Goal |
|---|---|---|
| W0 | 0–4 | REQ analysis + emailed questions, repo, shared packages, compose infra, gateway/identity skeleton, scenario-runner skeleton |
| W1 | 4–16 | **P0 vertical slice**: registration → payments (+sim) → allocation → admit cards → hub sim + scanning → key + scoring → merit → results → query. Scenarios 1, 2, 4, 7, 10 green |
| W2 | 16–20 | **Deploy to the public URL now** (finds the problems early). Record a rough video script |
| W3 | 20–29 | **P1**: 3, 5, 9, 11, 12, 13, 16, property tests, load test with real numbers |
| W4 | 29–34 | **P2** as far as time allows: 14, 15, 17, 18, tracing |
| W5 | 34–38 | Docs (solution, openapi, events, operations), video (≤3 min), clean-clone dry run, submission checklist |

---

## 1. LOCKED DECISIONS (change only through a new ADR)

| Topic | Decision | One-line reason |
|---|---|---|
| Product name | **ParikshaHub** | Matches the source brief; built around "a published result must never be wrong" |
| Language | TypeScript (strict) everywhere | Brief mandates TS backend; shared contracts between UI and services |
| Runtime | Node.js current LTS (pin exact version in `.nvmrc` and Docker) | Brief mandates Node |
| HTTP framework | **Express 5** | Brief names Express; a deviation costs a defence. Hot paths are bound by Redis/Postgres, not the framework; hot path uses a minimal middleware chain. Express 5 handles async errors natively |
| Validation | Zod | One schema → runtime validation + TS types + OpenAPI |
| Database | **PostgreSQL**, one cluster, **one database + one role per service** | Brief mandates PG; role-per-service makes "no service reads another's database" enforced, not hoped |
| ORM / migrations | **Drizzle ORM + drizzle-kit** | Close to SQL: needs `ON CONFLICT`, `FOR UPDATE SKIP LOCKED`, advisory locks, partitioning, check constraints; Prisma fights these |
| Cache / hot state | **Redis**, two instances: `redis-cache` (LRU) and `redis-state` (AOF, no eviction) | Locks, rate-limit buckets, clock, release pointer must never be evicted; cache may be |
| Broker | **RabbitMQ** (topic exchange for events; quorum queues for work; DLX + TTL retry queues; separate priority lanes) | Per-queue competing consumers, native DLQ, prefetch back-pressure, priority lanes, easy to kill/scale in a demo. Kafka = heavier ops, no native priority/DLQ. RabbitMQ does not keep history, so history lives in the **audit ledger** (see below) |
| Reliability pattern | **Transactional outbox + inbox (idempotent consumer)** in every service | State and the event it announces commit in one DB transaction; consumers dedupe by event id |
| History / rebuild | `parikshahub_audit_svc` = append-only, hash-chained global event ledger with replay API | Read models and the merit list are rebuilt from history (scenario 18) |
| Object storage | **MinIO** (S3 API only; pin the image tag) via AWS SDK v3 | S3-compatible, local; code only speaks S3 so it can be swapped |
| PDF / QR / images | `pdfkit`, `qrcode`, `sharp` (or `pngjs`) | PDFs generated in-process, no headless browser (9 lakh PDFs) |
| Signing | Ed25519 (`node:crypto`) with `kid` + JWKS | QR tokens, department webhooks, signed exports; verifiable without shared secrets |
| Numbers | Integer paise; integer quarter-marks; `decimal.js` for normalisation | Determinism and exactness |
| IDs | UUIDv7 / ULID (time-sortable) | Index-friendly, sortable, safe to expose |
| Observability | OpenTelemetry → Jaeger; Prometheus + Grafana; pino JSON logs; `correlationId` on every request/job/event | "Traceable across services from a single ID" |
| Frontend | React + Vite + TS, React Router, TanStack Query, Tailwind | Brief mandates React/Vite |
| Tests | Vitest, Supertest, fast-check (property-based), k6 (load) | All runnable inside containers |
| Repo | pnpm workspaces monorepo, one repo, one compose file | Microservices in code, deployed together in one `docker compose up` |
| Deployment | Single VM, Docker Compose, Caddy edge (auto-TLS) | "Microservices, deployed as a monolith" |
| Host requirement | Reviewer needs **only a container runtime** (no `make`, no Node, no pnpm) | Brief requirement; everything runs through `docker compose` |

### Why not Fastify / Kafka / Prisma (for the defence)
- **Fastify:** faster in micro-benchmarks, but the brief names Express and the lookup hot path is a Redis read. Documented as "swap later if profiling demands".
- **Kafka:** great replay, but heavy, no priority lanes, no built-in DLQ. We get replay from the audit ledger instead.
- **Prisma:** weak on raw concurrency primitives we depend on.

---

## 2. SERVICE MAP (repo layout and ownership)

Names follow `parikshahub_ui` / `parikshahub_<x>_svc`. Compose hostnames use kebab-case (`parikshahub-payments-svc`) because underscores are unsafe in DNS hostnames.

```
apps/parikshahub_ui
services/parikshahub_gateway_svc
services/parikshahub_identity_svc
services/parikshahub_registration_svc
services/parikshahub_payments_svc
services/parikshahub_allocation_svc
services/parikshahub_admitcard_svc
services/parikshahub_scanning_svc
services/parikshahub_attendance_svc
services/parikshahub_answerkey_svc
services/parikshahub_scoring_svc
services/parikshahub_merit_svc
services/parikshahub_results_svc
services/parikshahub_notification_svc
services/parikshahub_department_svc
services/parikshahub_query_svc
services/parikshahub_audit_svc
services/parikshahub_control_svc
simulators/parikshahub_sim_payment_svc
simulators/parikshahub_sim_sms_svc
simulators/parikshahub_sim_whatsapp_svc
simulators/parikshahub_sim_hub_svc
simulators/parikshahub_sim_department_svc
simulators/parikshahub_sim_centre_svc
packages/@parikshahub/*            (shared libraries, not services)
tools/parikshahub_scenarios        (scenario runner CLI)
tools/parikshahub_loadtest         (k6 scripts)
tools/board_progress
infra/                        (compose, rabbit defs, grafana, caddy, init sql)
docs/
```

| Service | Owns (its own DB) | Workers inside it | Tier |
|---|---|---|---|
| gateway | none (Redis rate limits) | — | P0 |
| identity | users, roles, keys, sessions | — | P0 |
| registration | applicants, applications, preferences, photos, waivers | photo-validator | P0 |
| payments | payment attempts, gateway events, ledger, refunds | reconciler, refund-worker | P0 |
| allocation | centres, capacities, seats, assignments, runs | allocation-worker, relocation-worker | P0 |
| admitcard | cards, runs, partitions | card-render (urgent + bulk lanes), run-sweeper | P0 |
| scanning | hubs, batches, sheets, review tasks, quarantine | upload-finaliser, omr-reader, image-validator | P0 |
| attendance | attendance events and state | attendance-folder | P1/P2 |
| answerkey | key sets, items, objections | objection-decider | P0 |
| scoring | answers, scores, rescore runs | score-worker, rescore-chunk-worker | P0 |
| merit | norm runs, stats, normalised marks, ranks, selections | normalisation-worker, rank-worker | P0 |
| results | result revisions, gates, release pointer, pipelines | publication-scheduler, pipeline-manager | P0/P1 |
| notification | requests, deliveries, templates | planner, channel senders, unreached-sweeper | P1 |
| department | feeds, endpoints, deliveries | dept-dispatcher | P1/P2 |
| query | read models (separate DB + Redis) | projectors, rebuilder, prewarm | P0/P1 |
| audit | event ledger, hash chain | archiver, sealer | P1 |
| control | clock, exam config, flags, seed | — | P0 |

---

## 3. EVENT VOCABULARY (naming contract)

- Exchange `parikshahub.events` (topic). Routing key `<domain>.<aggregate>.<fact>.v<N>`. Queues `<consumer>.<purpose>`; retry `<queue>.retry.<n>`; DLQ `<queue>.dlq`; priority lanes `<queue>.urgent` / `<queue>.bulk`.
- **Envelope** (all events): `id, type, version, occurredAt, producer, aggregateId, aggregateVersion, correlationId, causationId, traceparent, payload`.
- Core events: `registration.application.submitted.v1`, `registration.application.photo-updated.v1`, `registration.waiver.decided.v1`, `payment.fee.settled.v1`, `payment.fee.refunded.v1`, `payment.objection-fee.settled.v1`, `payment.objection-fee.refunded.v1`, `allocation.run.completed.v1`, `allocation.seat.assigned.v1`, `allocation.seat.released.v1`, `allocation.centre.cancelled.v1`, `admitcard.card.generated.v1`, `admitcard.card.invalidated.v1`, `admitcard.run.progressed.v1`, `admitcard.run.completed.v1`, `attendance.candidate.marked.v1`, `attendance.centre-shift.closed.v1`, `attendance.anomaly.sheet-for-absent.v1`, `scanning.batch.received.v1`, `scanning.sheet.stored.v1`, `scanning.sheet.read.v1`, `scanning.sheet.needs-review.v1`, `scanning.sheet.quarantined.v1`, `scanning.sheet.review-completed.v1`, `answerkey.version.published.v1`, `answerkey.version.finalised.v1`, `answerkey.objection.decided.v1`, `scoring.sheet.scored.v1`, `scoring.sheet.withheld.v1`, `scoring.rescore.completed.v1`, `scoring.completeness.reported.v1`, `merit.normalisation.completed.v1`, `merit.ranklist.built.v1`, `merit.selection.decided.v1`, `results.result-set.staged.v1`, `results.result-set.published.v1`, `results.revision.published.v1`, `notification.delivery.state-changed.v1`, `department.delivery.acknowledged.v1`, `control.clock.changed.v1`, `control.exam-config.published.v1`.

---

## 4. LOCKED DEFAULT ANSWERS TO THE BRIEF'S CONFLICTS AND GAPS

*(Each becomes an ADR + a line in `docs/solution.md`. Override only if the organisers answer differently.)*

| # | Gap or conflict | Default decision |
|---|---|---|
| D-01 | Fee charged twice after gateway timeout | One non-terminal payment attempt per (applicant, purpose) enforced by a partial unique index; new attempt blocked until the old one is reconciled. Merchant order id is our idempotency key. A second capture that still happens is auto-refunded and alerted |
| D-02 | Callback and status query disagree | Status query is authoritative for ambiguous states; state machine is monotonic; raw callbacks stored first and deduped; disagreement recorded |
| D-03 | What is "application time" for allocation order | Server `submittedAt` + monotonic `submittedSeq` of the completed application. A late payment callback does not lose a place; fee must be settled or waived before the allocation cut-off |
| D-04 | Allocation algorithm | Pure deterministic function. Order by (`submittedSeq`, id). Phase 1 places accessibility applicants on ground-floor seats; phase 2 places everyone by preference 1→2→3. Shifts balanced round-robin per district so shift populations stay comparable for normalisation |
| D-05 | Capacity may be below demand; invariant 3 says "exactly one seat" | Overflow pass: nearest district with capacity (district distance table or deterministic code order), flagged `overflow`; if still none, `UNALLOCATED` with reason and a controller worklist. Never fake a seat |
| D-06 | Centre cancels 3 days before | Only candidates of the cancelled centre-shifts move, via the same preference order excluding the cancelled centre; everyone else is untouched; same function, same determinism |
| D-07 | Scribe | Modelled as per centre-shift scribe slots next to ground-floor seats |
| D-08 | Scoring rules | +4 / −1 / 0 quarter-marks; dropped question = +4 for all (including blank); multi-answer question accepts any accepted answer; multiple bubbles on one question = treated as blank (configurable, flagged open question) |
| D-09 | **When scoring must wait for the review queue** | Scoring of a readable sheet never waits. **Normalisation waits** until every sheet in every shift is terminal (scored, absent-flagged, or quarantine-resolved) because mean and standard deviation need the full population. **Publication waits** for the same plus final key |
| D-10 | Normalisation detail | Population standard deviation over present and scored candidates; overall mean/SD pooled across all shifts; exact integer sums; round half-up to 2 dp only at the end; zero-variance shift guarded; policy is versioned data |
| D-11 | Key versions | A **KeySet** version covers all three papers atomically, so a revised key can never apply to two shifts and miss the third. Published versions are immutable |
| D-12 | When is an objection "upheld" | Upheld if the objector's claimed answer is in the revised accepted set, or the question is dropped. Otherwise rejected. Refund keyed by objection line id, so exactly once |
| D-13 | Publication | Result sets are **staged hidden**, hashed, pre-warmed. At minute T a single `release_pointer` flips; every read path also checks the Clock. Nothing is readable before T |
| D-14 | Corrections | Immutable numbered revisions with reason, parent link, content hash, hash-chained; nothing is ever updated or deleted |
| D-15 | **9 lakh notifications in 30 min vs SMS 100/s** | SMS alone delivers at most 1.8 lakh in 30 min. Waterfall: email (fast, cheap) + WhatsApp (opted-in, budget-capped) + SMS (throttled) with channel ack deadlines and escalation. Stated openly as a conflict in the solution document |
| D-16 | Duplicate-proof sending | At most once **per channel**: mark SENDING before the vendor call; crash in between = UNKNOWN → never resend on that channel, escalate to the next. At least once **across** channels |
| D-17 | Department notifications | Push with Ed25519 signature + per-department gap-free `seq`, plus pull catch-up API (`after=seq`) so a department that was down for a day recovers exactly |
| D-18 | Sheet identity and duplicates | Unique sheet serial; same hash = no-op; different hash for same serial = keep first, flag conflict for review, never overwrite |
| D-19 | Late/out-of-order attendance | Append-only events folded by (eventTime, centreSeq); latest wins, tie favours PRESENT; sheet for absent candidate is withheld; late PRESENT releases it; centre-shift attendance closure is a publication gate |
| D-20 | Privacy | Result lookup requires roll number + DOB, identical response for not-found and wrong-DOB; QR verify returns validity + masked minimal data, never photo/DOB; departments see only selected candidates of their posts |
| D-21 | Time | Shared virtual `Clock` set by `parikshahub_control_svc`; publication minute and deadlines testable without waiting |
| D-22 | Posts and selection | Candidate applies to ranked posts; selection by merit rank (serial dictatorship) against post vacancies; reservation categories configurable (P2) |
| D-23 | Tied marks at the very cutoff | Exact ties after all three tie-breakers share a rank; at the cutoff boundary resolve deterministically by roll number and flag for the controller |

---
## 5. REQUIREMENTS & ANALYSIS (REQ) — `docs/requirements.md`, `docs/adr/`

- [x] **REQ-01** [P0] Extract every stakeholder quote, fact, constraint and invariant into numbered requirements (R-001…) with source, type (functional / non-functional / invariant) and tier
- [x] **REQ-02** [P0] Write the **conflict register**: chairman "exact minute for everyone" vs pre-warming caches; 9 lakh notifications in 30 min vs SMS 100/s; WhatsApp reliable-but-costly-and-late-receipts vs SMS cheap-but-lossy; "scoring doesn't wait" vs "publish only when all scored"; allocation by application time vs late payment callbacks; "fair allocation" vs accessibility priority; "exactly one seat" vs total capacity possibly below demand; departments "know at once" vs endpoint down; refund exactly once vs gateway timeouts; normalisation needs all shifts vs fast results
- [x] **REQ-03** [P0] Write the **open-questions register** (shift assignment rule, overflow, scribe supply, posts/vacancies/reservation, SD type, waiver verification, objection-upheld rule, multi-bubble handling, photo visibility at the gate, lookup auth, tie at cutoff, what triggers admit-card reissue) each with the default decision from section 4
- [ ] **REQ-04** [P0] Email the organisers (prasanth.k@algohire.ai, shashi@algohire.ai) the **top ≤8 highest-impact questions before Sat 5 Dec 8:00 pm IST**; store questions and any answers in `docs/requirements.md`
  > PARTIAL: Top 8 clarification questions drafted and stored in `docs/requirements.md` §4; awaiting manual email dispatch to prasanth.k@algohire.ai and shashi@algohire.ai.
- [x] **REQ-05** [P0] Derive numeric budgets: lookups 20 lakh/h ≈ 556/s average (design for 10–20× burst in the first minutes); notifications 9 lakh/30 min = 500/s needed vs SMS 100/s; scan uploads 2 lakh/night ≈ 7/s but ~100 GB/night at ~500 KB/image; admit cards 9 lakh/48 h ≈ 5/s average but spiky; seat table ≈ 9–16 lakh rows
- [x] **REQ-06** [P0] Invariant → enforcing mechanism → test table (INV-1…10) in `docs/solution.md`
- [x] **REQ-07** [P0] Scenario → services → events → test table (SC-01…18)
- [x] **REQ-08** [P0] Glossary (roll number, shift, KeySet, revision, lane, seat class, hub, batch, sheet serial)
- [x] **REQ-09** [P0] ADRs (short decision records) for: broker, DB isolation, ORM, outbox/inbox, ids, time, signing, notification waterfall, normalisation policy, allocation algorithm, read models, deployment, Express choice
- [x] **REQ-10** [P1] PII inventory and data classification per field (who may see, retention, encryption)
- [x] **REQ-11** [P1] Assumptions log: "what we'd do differently with real data"
- [x] **REQ-12** [P1] Threat model (STRIDE) for gateway, hub upload, department webhooks, result lookup, QR verify
- [ ] **REQ-13** [P2] Capacity model spreadsheet: queue drain times per worker count for admit cards, scoring, notifications

---

## 6. REPOSITORY & DEVELOPER EXPERIENCE (REPO)

- [x] **REPO-01** [P0] Initialise git repo, public-ready: no secrets, no real personal data, `.gitignore`, `.env.example`
- [x] **REPO-02** [P0] pnpm workspace: `apps/`, `services/`, `simulators/`, `packages/`, `tools/`, `infra/`, `docs/`
- [x] **REPO-03** [P0] Strict base `tsconfig`, project references, path aliases for `@parikshahub/*`
- [x] **REPO-04** [P0] ESLint + Prettier + EditorConfig; rule banning `Date.now()`/`new Date()` outside `@parikshahub/clock`
- [x] **REPO-05** [P0] Conventional commits (commitlint) + husky pre-commit (lint, typecheck changed packages)
- [ ] **REPO-06** [P0] One shared multi-stage `Dockerfile` taking `SERVICE=<name>` build arg (single build cache, small images, non-root user)
  > PARTIAL: Shared multi-stage Dockerfile added; Docker build verification pending first service + Compose setup (INF-01).
- [x] **REPO-07** [P0] Service template (generator script) so each service starts from the same skeleton: config, http, db, outbox, inbox, health, metrics, graceful shutdown
- [x] **REPO-08** [P0] `docs/dependencies.md` log; `docs/ai-usage.md` log
- [ ] **REPO-09** [P1] Dependabot/renovate config, `pnpm audit` in CI
  > PARTIAL: `.github/dependabot.yml` added; GitHub Actions run pending remote push.
- [ ] **REPO-10** [P1] Secret scanning (gitleaks) pre-commit and CI
- [x] **REPO-11** [P1] `CONTRIBUTING.md`-style section in README: how to add a service, an event, a migration
- [x] **REPO-12** [P0] `tools/board_progress`: parses `PRODUCT_COMPLETION_BOARD.md`, prints counts and % per section and per tier, non-zero exit if a ticked item has a `BLOCKED` note
- [x] **REPO-13** [P2] Optional convenience `Makefile` / `run.sh` that only wraps `docker compose` (never required)

---

## 7. SHARED PACKAGES (PKG) — `packages/@parikshahub/*`

- [x] **PKG-01** [P0] `config`: Zod env schema per service, fail-fast with readable errors, secrets never logged
- [x] **PKG-02** [P0] `ids`: UUIDv7/ULID generator + parse + branded id types
- [x] **PKG-03** [P0] `clock`: `Clock` interface, `SystemClock`, `VirtualClock`, `RemoteClock` (polls/subscribes to control svc ≤250 ms), `sleepUntil`, injected everywhere
- [x] **PKG-04** [P0] `contracts`: Zod schemas for every REST DTO and every event payload, versioned (`v1`, `v2`), TS types exported, JSON-schema export for docs
- [x] **PKG-05** [P0] `events`: envelope builder/validator, topology constants (exchange, routing keys, queue names), producer/consumer helpers
- [x] **PKG-06** [P0] `db`: Drizzle helpers, transaction wrapper, advisory-lock helper, optimistic `version` helper, migration runner, `ON CONFLICT` helpers, bulk insert in chunks
- [x] **PKG-07** [P0] `outbox`: write event in the **same transaction** as state change; relay with `FOR UPDATE SKIP LOCKED`, publisher confirms, ordered per aggregate, backoff, metrics (lag, size)
- [x] **PKG-08** [P0] `inbox`: `processed_events(event_id, consumer)` unique insert in the handler transaction; at-least-once in, effectively-once out
- [x] **PKG-09** [P0] `queue`: worker framework — concurrency, prefetch (back-pressure), retry via TTL retry queues with exponential backoff + jitter, DLQ with failure reason headers, poison-message classification (retryable vs permanent), pause/resume, graceful drain on SIGTERM, priority lanes, metrics
- [x] **PKG-10** [P0] `http`: Express 5 factory — helmet, request-id/traceparent, RFC 7807 problem+json errors, Zod validation middleware, `/healthz` `/readyz` `/metrics`, graceful shutdown, body limits, timeouts
- [x] **PKG-11** [P0] `idempotency`: `Idempotency-Key` middleware with request-hash check (same key + different body → 422), in-progress lock, stored response replay, TTL
- [x] **PKG-12** [P0] `telemetry`: OpenTelemetry setup, pino logger with `correlationId`, `traceparent` propagation through HTTP **and AMQP headers**
- [x] **PKG-13** [P0] `money`: paise integer type, safe add/sub, ledger entry types
- [x] **PKG-14** [P0] `marks`: quarter-mark fixed-point type, scoring function (pure), normalisation function (decimal.js, half-up 2 dp), exact integer sum/sum-of-squares aggregates
- [x] **PKG-15** [P0] `storage`: S3 client wrapper, presigned PUT/GET, multipart helpers, content-addressed key builders, existence checks
- [x] **PKG-16** [P0] `crypto`: Ed25519 sign/verify with `kid`, JWKS build/parse, HMAC, SHA-256, hash-chain helper, constant-time compare
- [x] **PKG-17** [P0] `authz`: JWT verification, role/permission helpers, row-ownership helpers
- [x] **PKG-18** [P0] `testkit`: virtual clock, builders/factories (applicant, centre, sheet…), event capture, wait-for-eventually helper, invariant checker hooks, seeded PRNG
- [x] **PKG-19** [P1] `upcasters`: registry to upgrade older event versions to current shape on consume
- [x] **PKG-20** [P1] `circuit`: circuit breaker + bulkhead + retry-with-jitter for outbound calls
- [x] **PKG-21** [P1] `ratelimit`: Redis token-bucket (Lua, atomic), distributed, with fake-clock support
- [x] **PKG-22** [P1] `lease`: DB/Redis lease with heartbeat and expiry for long jobs (chunk ownership)
- [x] **PKG-23** [P0] Unit tests for every package; coverage threshold enforced for `outbox`, `inbox`, `idempotency`, `marks`, `crypto`

---

## 8. INFRASTRUCTURE & ONE-COMMAND ENVIRONMENT (INF) — `infra/`, `docker-compose.yml`

- [ ] **INF-01** [P0] Root `docker-compose.yml`: every service, worker, Postgres, Redis ×2, RabbitMQ, MinIO, simulators, UI, edge; **`docker compose up --build` is the one command** from a fresh clone
  > PARTIAL: Root `docker-compose.yml` + `.dockerignore` wired with all 17 services, 5 simulators, `migrator`, `seed`, `parikshahub-ops-sidecar`, static Nginx `parikshahub-ui`, `caddy`, `tools`, `scenarios`, `loadtest`, and `obs`; validated via `docker compose config -q` and `tools/ops/infra.test.ts`.
  > BLOCKED: Live `docker compose up --build` cannot execute yet because `com.docker.service` (Docker Desktop Service) is stopped and requires host/admin launch.
- [ ] **INF-02** [P0] Compose profiles: `core`, `sims`, `obs`, `ui`, `tools`, `loadtest`; default `up` starts the whole platform with demo data
  > PARTIAL: Default `up` starts all core services, simulators, UI, `migrator`, and `seed`; optional profiles `obs`, `tools`, `scenarios`, and `loadtest` are wired and validated (`docker compose --profile ... config -q`).
  > BLOCKED: Live multi-profile `up --build` pending Docker Desktop daemon.
- [ ] **INF-03** [P0] Postgres init script: create database **and** least-privilege role per service (a service role cannot connect to another service's DB)
  > PARTIAL: `infra/postgres/init-databases.sh` creates all 16 isolated DBs/roles (`REVOKE ALL ON DATABASE ... FROM PUBLIC`) and `tools/ops/compose-ops.mjs verify-isolation` tests cross-DB denial; pending live Postgres container verification.
- [ ] **INF-04** [P0] One-shot `migrator` jobs run each service's migrations before it starts (`depends_on: service_completed_successfully`)
  > PARTIAL: `infra/postgres/migrate-all.sh` and `migrator` Compose job added (`depends_on: migrator: condition: service_completed_successfully` on all 16 DB services, verified in `tools/ops/infra.test.ts`); pending live container boot.
- [ ] **INF-05** [P0] RabbitMQ `definitions.json` loaded at boot: exchanges, quorum queues, bindings, DLX/DLQ, TTL retry queues (e.g. 5 s / 30 s / 5 min), priority lane queues, policies (length limits, overflow=reject-publish for back-pressure)
  > PARTIAL: `infra/rabbitmq/definitions.json`, `rabbitmq.conf`, and `enabled_plugins` complete with 3 TTL retry tiers (`5s/30s/300s`) + DLQs + bindings across all 17 work queues and priority lanes (`infra.test.ts` passed); pending live RabbitMQ boot check.
- [ ] **INF-06** [P0] Redis config: `redis-cache` (allkeys-lru), `redis-state` (AOF everysec, noeviction); documented which keys live where
  > PARTIAL: `infra/redis/redis-cache.conf`, `redis-state.conf`, and `infra/redis/README.md` verified by `infra.test.ts`; pending live container verification.
- [ ] **INF-07** [P0] MinIO + bucket bootstrap job (`sheets`, `cards`, `photos`, `exports`, `results`), CORS, versioning on `sheets`
  > PARTIAL: `infra/minio/init-buckets.sh` and `MINIO_API_CORS_ALLOW_ORIGIN` configured for all 5 private buckets, `sheets` versioning, and browser CORS (`infra.test.ts` passed); pending live MinIO container check.
- [ ] **INF-08** [P0] Healthchecks + readiness on all containers; `depends_on` with health conditions; restart policy `unless-stopped`
  > PARTIAL: Healthchecks added across infra, services, simulators, `parikshahub-ui` (`apps/parikshahub_ui/Dockerfile`), `caddy`, `prometheus`, `grafana`, and `parikshahub-ops-sidecar`, with `restart: unless-stopped` and `service_healthy` / `service_completed_successfully` dependencies; pending live container check.
- [ ] **INF-09** [P0] Seed container: demo data via real APIs/events (small by default; flag for large)
  > PARTIAL: One-shot `seed` container (`tools/seed-demo.mjs`) wired in `docker-compose.yml` driving real Gateway HTTP endpoints (`/api/staff/control/seed`, OTP login, draft/submit application, fee initiation) with `SEED_SCALE` / `SEED_VALUE`; pending live container execution.
- [ ] **INF-10** [P0] `tools` container (Node + pnpm + k6 CLI/or separate image) so **tests, scenario runner and load test run without installing anything**: `docker compose run --rm tools test`, `... scenarios run all`, `... loadtest`
  > PARTIAL: Dedicated `tools/Dockerfile` (Node 24.15 + pnpm + `k6` + `docker-cli` + `psql`) and `tools/docker-tools-entrypoint.sh` plus `loadtest` (`grafana/k6:0.56.0`) and `scenarios` services wired; pending live Docker build/run.
- [ ] **INF-11** [P0] Scale any worker: `docker compose up -d --scale parikshahub-scoring-worker=3`; every worker is stateless and safe to run N copies; documented in README
  > PARTIAL: Stateless scaling configured (zero host ports on workers, `Makefile` `scale-workers` target, documented in `README.md`); live `--scale` verification pending Docker daemon.
- [ ] **INF-12** [P0] Stop/kill/restart one component without touching the rest: documented commands + scripts; each component restarts cleanly and rejoins
  > PARTIAL: `tools/ops/compose-ops.mjs kill-restart`, `Makefile` `kill-restart` target, and `README.md` commands added; live kill/restart verification pending Docker daemon.
- [ ] **INF-13** [P1] Observability stack in `obs` profile: OTel collector, Jaeger, Prometheus, Grafana (provisioned datasource + dashboards), RabbitMQ prometheus plugin
  > PARTIAL: `infra/obs/prometheus.yml` (all 17 services + `rabbitmq:15692`), `infra/rabbitmq/enabled_plugins` (`rabbitmq_prometheus`), OTel collector, Jaeger, and Grafana provisioning (`datasources.yml`, `dashboards.yml`, `parikshahub-overview.json`) added and verified in `infra.test.ts`; pending live `obs` profile verification.
- [ ] **INF-14** [P1] Edge: Caddy (TLS, HTTP/2, compression, static UI, reverse proxy to gateway, security headers, request-size limits)
  > PARTIAL: `caddy` container & `infra/caddy/Caddyfile` (`CADDY_SITE_ADDRESS`, compression, HSTS/security headers, 64MB body limit, `/api/*` + `/v/*` + `/docs*` + `/healthz` + UI static proxy) configured; live TLS/domain verification pending.
- [ ] **INF-15** [P1] Resource limits/reservations per container so a laptop can run it; documented minimum RAM
  > PARTIAL: Per-container `deploy.resources.limits` / `reservations` added across `docker-compose.yml` and 8 GB minimum RAM documented in `README.md` and `docs/operations.md`; live footprint check pending Docker daemon.
- [ ] **INF-16** [P1] Mailpit container as email sink (the third notification channel, justified in ADR)
  > PARTIAL: `mailpit` container wired with healthcheck & resource limits; live SMTP/UI verification pending Docker daemon.
- [ ] **INF-17** [P1] Ops sidecar with Docker socket (restricted, `sysops` only) so the control plane and scenario runner can kill/restart containers; clearly flagged as a demo/ops facility
  > PARTIAL: Restricted `parikshahub-ops-sidecar` (`tools/ops-sidecar/server.mjs`) with constant-time `x-ops-token`, `parikshahub-*` allowlist, and `ENABLE_OPS_SIDECAR` flag wired in `docker-compose.yml` and documented in `README.md` & `docs/dependencies.md`; pending live container verification.
- [ ] **INF-18** [P1] Named volumes for Postgres, RabbitMQ, MinIO, Redis-state; `reset` command wipes cleanly
  > PARTIAL: Named volumes (`pgdata`, `redis_state_data`, `rabbitmq_data`, `minio_data`, `caddy_data`), `Makefile` `reset-demo`, and `tools/ops/compose-ops.mjs reset` configured; live wipe verification pending Docker daemon.
- [ ] **INF-19** [P1] Startup ordering resilience test: start services in random order, platform converges
  > PARTIAL: `tools/ops/compose-ops.mjs random-order-boot` implemented (`Makefile` `verify-inf` target); live execution pending Docker daemon.
- [ ] **INF-20** [P2] PgBouncer in front of Postgres; connection budgets per service
- [ ] **INF-21** [P2] Postgres tuning notes (shared_buffers, WAL, autovacuum for large tables) in operations doc
  > PARTIAL: PostgreSQL tuning table (`shared_buffers`, `work_mem`, `wal_level`, `autovacuum` on `outbox_events`/`scores`/`sheets`, PgBouncer note) added in `docs/operations.md` §1b; live 9L PG profiling pending.
- [ ] **INF-22** [P3] Loki + Promtail for log search by `correlationId`
- [ ] **INF-23** [P3] Compose "lite" profile that co-locates low-traffic services in fewer containers for small hosts (network boundaries unchanged)

---
## 9. `parikshahub_gateway_svc` — edge API (GW)

- [ ] **GW-01** [P0] Express 5 skeleton from the service template; `/healthz`, `/readyz`, `/metrics`
  > PARTIAL: Implemented + Supertest verified; awaiting Docker Compose runtime verification.
- [ ] **GW-02** [P0] JWT verification (JWKS from identity, cached, rotation-aware, clock-skew tolerant via `Clock`)
  > PARTIAL: Implemented + unit tested; awaiting Docker Compose runtime verification.
- [ ] **GW-03** [P0] Declarative route → role policy table, **deny by default**
  > PARTIAL: Implemented (`ROUTE_POLICIES`) + unit tested; awaiting Docker Compose runtime verification.
- [ ] **GW-04** [P0] Reverse proxy to upstream services with timeouts; retries only for idempotent GETs
  > PARTIAL: Implemented + unit tested; awaiting Docker Compose runtime verification.
- [ ] **GW-05** [P0] Generate/propagate `x-request-id` + `traceparent` at the edge; echo in every response
  > PARTIAL: Implemented + unit tested; awaiting Docker Compose runtime verification.
- [ ] **GW-06** [P0] Separate route groups: `/api/public`, `/api/candidate`, `/api/staff`, `/api/hub`, `/api/dept`
  > PARTIAL: Implemented + unit tested; awaiting Docker Compose runtime verification.
- [ ] **GW-07** [P0] Hub authentication (per-hub token) and department authentication (key id + signature/API key)
  > PARTIAL: Implemented + unit tested; awaiting Docker Compose runtime verification.
- [ ] **GW-08** [P1] Redis token-bucket rate limits per IP / user / route class (result lookup and OTP strictest); `429` + `Retry-After`
  > PARTIAL: Implemented via `@parikshahub/ratelimit` (`RedisTokenBucketLimiter` + `InMemoryTokenBucketLimiter`) with `OTP` / `LOOKUP` / `PUBLIC` / `AUTH_USER` / `HUB` / `DEPT` limits returning `429` + `Retry-After` (`gateway.test.ts` verified); live Redis Lua check pending Compose.
- [ ] **GW-09** [P1] Circuit breaker + bulkhead per upstream; `503` problem+json with retry hint; read routes (results, admit status, QR verify) go **only** to `query_svc`
  > PARTIAL: Implemented per-upstream `CircuitBreaker` + `Bulkhead` (`@parikshahub/circuit`) returning `503` + `Retry-After`, and routed `/api/public/results`, `/api/public/verify`, `/v/:token`, `/api/candidate/admitcards/status`, and `/api/candidate/status` strictly to `query_svc` (`gateway.test.ts` verified); Compose check pending.
- [ ] **GW-10** [P1] Require `Idempotency-Key` on mutating public POSTs and pass it through
  > PARTIAL: Enforced `requiresIdempotencyKey` (`400` problem+json when absent, forwarded upstream when present) and updated UI `ParikshaApiClient` (`gateway.test.ts` verified); Compose check pending.
- [ ] **GW-11** [P1] Minimal middleware chain on the result-lookup hot path (measured, documented)
  > PARTIAL: Fast-path `/api/public/results/lookup`, `/api/public/verify/:token`, `/v/:token` mounted ahead of JWT/RBAC/idempotency overhead, measured in `gateway.test.ts` and documented in `docs/operations.md` §2.1; live k6 Compose check pending.
- [ ] **GW-12** [P1] Aggregated OpenAPI served at `/docs`; CI check that spec matches contracts
  > PARTIAL: Implemented `/docs`, `/docs/openapi.json`, and `/docs/openapi.yaml` from `@parikshahub/contracts` (`src/openapi.ts`) with contract parity assertions in `gateway.test.ts`; Compose check pending.
- [ ] **GW-13** [P1] Maintenance/read-only flag from control svc honoured at the edge
  > PARTIAL: Added `/flags` to `control_svc` (`ctl:flags:snapshot` in `redis-state`) and `FlagsCache` enforcement in `gateway_svc` returning `503` + `Retry-After` (`gateway.test.ts` verified); Compose check pending.
- [ ] **GW-14** [P1] SSE endpoint passthrough for live progress (admit-card status, campaign progress)
  > PARTIAL: Implemented streaming `text/event-stream` passthrough with `x-accel-buffering: no` and disconnect abort handling (`gateway.test.ts` verified); Compose check pending.
- [ ] **GW-15** [P1] Tests: authZ matrix (every route × every role), rate limits, upstream-down behaviour, IDOR attempts
  > PARTIAL: Full 12-role × protected-route RBAC matrix, rate limits, circuit breaker/bulkhead, flags, SSE, and OpenAPI parity verified in `gateway.test.ts` (plus horizontal IDOR in `invariants_and_security.test.ts`); Compose verification pending.
- [ ] **GW-16** [P2] Sampled access log without PII; per-hub quotas; slow-request detection
  > PARTIAL: Implemented sampled PII-free access logging, slow-request warnings, and per-hub rate-limit isolation (`gateway.test.ts` verified); Compose verification pending.
- [ ] **GW-17** [P3] Request signing option for hubs (replay-proof timestamp+nonce)

## 10. `parikshahub_identity_svc` — users, roles, tokens (ID)

- [ ] **ID-01** [P0] Schema: users, roles, role_assignments, scopes, refresh tokens, signing keys
  > PARTIAL: `migrations/001_init.sql` + service implemented; awaiting Compose runtime verification.
- [ ] **ID-02** [P0] Roles: `candidate`, `controller`, `finance`, `subject_expert`, `scanning_ops`, `reviewer`, `department`, `helpdesk`, `chairman`, `sysops`, `admin`, plus hub principals
  > PARTIAL: All 12 roles wired & tested; awaiting Compose runtime verification.
- [ ] **ID-03** [P0] Candidate login by mobile/email OTP (simulated OTP delivery, visible in a dev inbox), OTP rate limits and lockout
  > PARTIAL: Implemented + unit tested; awaiting Compose runtime verification.
- [ ] **ID-04** [P0] Staff login with argon2id passwords
  > PARTIAL: Implemented using Node 24 native `argon2id` + unit tested; awaiting Compose runtime verification.
- [ ] **ID-05** [P0] Ed25519-signed short-lived access JWT + rotating refresh token with reuse detection; JWKS endpoint with `kid`
  > PARTIAL: Implemented + unit tested; awaiting Compose runtime verification.
- [ ] **ID-06** [P0] **Demo accounts: one login per role** seeded (credentials listed in README and on the login page of the demo)
  > PARTIAL: Seeded in `identity_svc` (`DEMO_ACCOUNTS`) and listed in `README.md` + UI `/login`; awaiting Compose runtime verification.
- [ ] **ID-07** [P1] Hub principals (30 hubs) with rotatable credentials
  > PARTIAL: 30 hub principals (`HUB_01..HUB_30`), `POST /auth/hub/verify`, and `POST /principals/hubs/:hubId/rotate` implemented & tested (`identity.test.ts`); Compose PG verification pending.
- [ ] **ID-08** [P1] Department principals, API credentials, rotate/revoke
  > PARTIAL: 40 department principals (`DEPT_01..DEPT_40`), `POST /auth/department/verify`, rotate, and revoke implemented & tested (`identity.test.ts`); Compose PG verification pending.
- [ ] **ID-09** [P1] Permission matrix document generated from the policy table
  > PARTIAL: `tools/generate-permission-matrix.mjs` generates `docs/permissions.md` from `ROUTE_POLICIES` & `RoleSchema` (`identity.test.ts` verified); Compose verification pending.
- [ ] **ID-10** [P1] Session revocation list in `redis-state`; logout-all
  > PARTIAL: `POST /auth/logout-all` (`id:revoked_after:<userId>` in `redis-state`) + refresh revocation + gateway edge check implemented & tested (`identity.test.ts`); live Redis Compose check pending.
- [ ] **ID-11** [P1] Login audit events; brute-force protection
  > PARTIAL: 5-failure 15-minute brute-force lockout + PII-free `login_audit_events` (`GET /audit/logins`) implemented & tested (`identity.test.ts`); Compose PG verification pending.
- [ ] **ID-12** [P1] Events via outbox: `identity.user.created.v1`, `identity.role.changed.v1`
  > PARTIAL: Added schemas to `@parikshahub/contracts` and outbox emission (`enqueueOutboxEvent` + `emittedEvents`) on user create & role change (`identity.test.ts` verified); live RabbitMQ outbox relay pending.
- [ ] **ID-13** [P2] Key rotation procedure with overlap window and test
  > PARTIAL: `POST /keys/rotate` with `overlapWindowMs` JWKS pruning implemented & tested (`identity.test.ts`); Compose verification pending.
- [ ] **ID-14** [P3] TOTP second factor for staff roles
- [ ] **ID-15** [P1] Tests: token tampering, expiry (virtual clock), refresh reuse, role escalation attempts
  > PARTIAL: All tampering, VirtualClock expiry, refresh reuse, role escalation, brute-force, logout-all, and key overlap suites pass in `identity.test.ts`; Compose verification pending.

## 11. `parikshahub_registration_svc` — applicants and applications (REG)

- [ ] **REG-01** [P0] Schema: applicants, applications, ranked post choices, 3 ranked district preferences (distinct), accessibility needs, waiver claims, photo versions, documents
  > PARTIAL: `migrations/001_init.sql` + service implemented; awaiting Compose runtime verification.
- [ ] **REG-02** [P0] Application state machine: `DRAFT → SUBMITTED → FEE_PENDING → COMPLETE → …` with legal transitions only
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **REG-03** [P0] Application window enforced with `Clock` (open/close times from exam config)
  > PARTIAL: Implemented & unit tested with VirtualClock; awaiting Compose runtime verification.
- [ ] **REG-04** [P0] Roll number generator: unique, deterministic from seed in tests, with check digit
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **REG-05** [P0] Submit is idempotent (unique candidate × exam cycle); `submittedSeq` from a Postgres sequence, `submittedAt` from `Clock`
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **REG-06** [P0] Photo upload via presigned PUT; validation (type, size, dimensions); content-hash; versioned `photoVersion`; emit `registration.application.photo-updated.v1`
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **REG-07** [P0] Emit `registration.application.submitted.v1` (carries prefs, needs, seq) via outbox
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **REG-08** [P1] Fee-waiver claim with document upload + staff review → `registration.waiver.decided.v1`
- [ ] **REG-09** [P1] Accessibility need declaration (ground floor / scribe) with evidence and controller approval
- [ ] **REG-10** [P1] Edit rules: preferences editable until the correction window closes; locked after allocation
- [ ] **REG-11** [P1] Candidate sees only their own profile (ownership checks) — IDOR tests
- [ ] **REG-12** [P1] Consume `payment.fee.settled.v1` to move the application to `COMPLETE` (idempotent, out-of-order tolerant)
- [ ] **REG-13** [P2] Duplicate-applicant detection (phone + DOB + name similarity) → staff review
- [ ] **REG-14** [P2] Field-level encryption for sensitive columns
- [ ] **REG-15** [P1] Tests: window boundaries, duplicate submit, sequence monotonicity under concurrency, photo version bump

## 12. `parikshahub_payments_svc` — fees, objection fees, refunds, ledger (PAY)

- [ ] **PAY-01** [P0] Schema: `payment_attempts`, `gateway_events` (raw, unique on gateway event id + payload hash), `ledger_entries` (append-only, double-entry, unique idempotency key), `refunds`, `payables`
  > PARTIAL: `migrations/001_init.sql` created with partial unique indexes; awaiting Compose runtime verification.
- [ ] **PAY-02** [P0] Fee payable ₹500 (50000 paise); waived applicants take a ₹0 path with no gateway call
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **PAY-03** [P0] `POST /payments/fee`: create-or-return the active attempt; **partial unique index** allows only one non-terminal attempt per (applicant, purpose)
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **PAY-04** [P0] Gateway adapter interface (create order, status query, refund, verify callback signature) + simulator implementation; timeouts everywhere
  > PARTIAL: Implemented (`HttpPaymentGatewayAdapter` + `PaymentSimulator`); awaiting Compose runtime verification.
- [ ] **PAY-05** [P0] Callback endpoint: verify signature, **store raw event first**, dedupe, return 200 fast, process through a queue
  > PARTIAL: Signature check, raw store, and dedupe implemented; async queue worker wiring pending Compose.
- [ ] **PAY-06** [P0] Monotonic state machine `CREATED → PENDING → SUCCESS | FAILED | EXPIRED`; `SUCCESS` terminal; conflicting evidence recorded; status query wins on conflict
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **PAY-07** [P0] Emit `payment.fee.settled.v1` **exactly once** (guarded by the unique transition, same transaction as the outbox row)
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **PAY-08** [P0] Reconciler worker: re-queries PENDING/UNKNOWN attempts past a threshold with backoff
  > PARTIAL: `reconcileStaleAttempts` implemented; awaiting Compose runtime verification.
- [ ] **PAY-09** [P0] Ledger: balanced entries, paise integers, SQL check that debits = credits
  > PARTIAL: Balanced paise double-entry postings implemented & tested; awaiting Compose runtime verification.
- [ ] **PAY-10** [P0] Block a new attempt while the previous one is unresolved (D-01)
  > PARTIAL: Implemented & unit tested; awaiting Compose runtime verification.
- [ ] **PAY-11** [P1] Duplicate-capture detection (second SUCCESS, different gateway txn) → ledger refund + alert
- [ ] **PAY-12** [P1] Objection fees: `POST /payments/objection-fee` with line items {questionNo, claimedAnswer}; ₹100 × n; each line gets an `objectionFeeLineId`
- [ ] **PAY-13** [P1] On settle emit `payment.objection-fee.settled.v1` with the line items
- [ ] **PAY-14** [P1] Consume `answerkey.objection.decided.v1`: if upheld, create refund keyed **uniquely by `objectionFeeLineId`**
- [ ] **PAY-15** [P1] Refund worker: gateway refund with idempotency reference; timeout → query by reference; states `REFUND_PENDING → REFUNDED`; emits `payment.objection-fee.refunded.v1` once
- [ ] **PAY-16** [P1] Late objection payment (after window) → automatic refund path, exactly once
- [ ] **PAY-17** [P1] `Idempotency-Key` on public POSTs
- [ ] **PAY-18** [P1] Finance console APIs: payment lookup, force re-query (audited), mismatch list, daily collection, CSV export
- [ ] **PAY-19** [P1] Daily settlement-file reconciliation against the simulator's report
- [ ] **PAY-20** [P2] Fee-waiver ledger memo; payment receipts PDF
- [ ] **PAY-21** [P1] `/internal/invariants`: fee charged ≤ 1 per applicant; refunds ≤ 1 per line; ledger balanced
- [ ] **PAY-22** [P0] Tests (SC-01): timeout, success callback twice, one an hour late (virtual clock), callback vs status disagreement, concurrent create attempts, crash between callback store and processing
  > PARTIAL: In-process `SC-01` Supertest suite passes against `PaymentSimulator`; awaiting live Compose scenario runner verification.
- [ ] **PAY-23** [P1] Property-based test: random permutations/duplications/delays of {callback-success, callback-fail, status-query, timeout, user-retry} never produce more than one settlement or one refund (INV-1)
  > PARTIAL: Verified with `fast-check` (`numRuns: 20, seed: 42`) in `property_invariants.test.ts`; live Compose Postgres test pending.

## 13. `parikshahub_allocation_svc` — centres, seats, allocation (ALC)

- [ ] **ALC-01** [P0] Schema: `centres`, `centre_shift_capacity` (seats, ground seats, scribe slots), **materialised `seats`** (centre, shift, seat_no, class), `assignments`, `allocation_runs`, input replica tables
  > PARTIAL: `migrations/001_init.sql` created; awaiting Compose runtime verification.
- [ ] **ALC-02** [P0] DB-enforced invariants: `assignments.seat_id` **UNIQUE** (a seat holds one candidate) and `assignments.candidate_id` **UNIQUE** per exam cycle (a candidate holds one seat) → INV-2/INV-3 hold even if code is buggy
  > PARTIAL: Enforced in `migrations/001_init.sql` + service invariant check; awaiting Compose PG verification.
- [ ] **ALC-03** [P0] Input replica built from `registration.application.submitted.v1`, `payment.fee.settled.v1`, `registration.waiver.decided.v1` (eligible = settled or waived)
  > PARTIAL: Schema & `upsertEligibleApplicant` implemented; RabbitMQ consumer wiring pending Compose.
- [ ] **ALC-04** [P0] **Pure deterministic allocation core** (`allocation-core` package, no I/O) implementing D-04/D-05/D-07
  > PARTIAL: Pure core (`src/core.ts`) implemented & tested at 9L scale; awaiting Compose runtime check.
- [ ] **ALC-05** [P0] Run entity with `input_fingerprint` (hash of sorted inputs + capacity + config + algorithm version) and `output_fingerprint`; same fingerprint → return the existing run (idempotent, identical)
  > PARTIAL: Implemented & unit tested; awaiting Compose verification.
- [ ] **ALC-06** [P0] Write results to a **run-scoped staging table**, validate invariants in SQL, then atomically promote (`current_run` pointer) — no partial allocation is ever visible
  > PARTIAL: Staging table + pre-promotion invariant verification implemented; awaiting Compose verification.
- [ ] **ALC-07** [P0] Single run at a time per exam cycle (advisory lock)
  > PARTIAL: Advisory lock helper ready (`@parikshahub/db`); awaiting Compose PG check.
- [ ] **ALC-08** [P0] Emit `allocation.run.completed.v1` + per-candidate `allocation.seat.assigned.v1` (chunked bulk outbox)
  > PARTIAL: Outbox event emission implemented; awaiting Compose verification.
- [ ] **ALC-09** [P0] Property-based tests on the core: never over capacity, each candidate ≤ 1 seat, deterministic under input permutation, accessibility need always met when capacity exists, first-preference monotonicity
  > PARTIAL: `fast-check` property suite passes in `allocation.test.ts`; awaiting Compose `tools test` run.
- [ ] **ALC-10** [P0] Test at scale (SC-02): ≥ 9 lakh synthetic applicants in the runner, run twice, identical `output_fingerprint`
  > PARTIAL: 900,000-applicant determinism passes in `allocation.test.ts`; awaiting scenario runner integration (`TST-04`).
- [ ] **ALC-11** [P1] Fairness report: share getting preference 1/2/3/overflow, per-district fill %, unmet-need list (must be empty)
- [ ] **ALC-12** [P1] Overflow and `UNALLOCATED` worklist for the controller
- [ ] **ALC-13** [P1] **Centre cancellation** `POST /centres/:id/cancel`: compute the minimal move set (only candidates of the cancelled centre-shifts), same preference order excluding the cancelled centre, deterministic, idempotent
- [ ] **ALC-14** [P1] Emit `allocation.centre.cancelled.v1`, `allocation.seat.released.v1`, new `assigned.v1` with `supersedes` reference
- [ ] **ALC-15** [P1] Cancellation with insufficient capacity → partial move + flagged remainder + controller workflow
- [ ] **ALC-16** [P1] Capacity-reduction handling; allocation freeze after admit-card release (changes only via controlled request)
- [ ] **ALC-17** [P1] Run diff endpoint (what moved between run A and B); dry-run (what-if) mode
- [ ] **ALC-18** [P1] Controller APIs: trigger run, status, stats, CSV download
- [ ] **ALC-19** [P1] `/internal/invariants`: no seat double-booked, no candidate double-seated, no capacity breach
- [ ] **ALC-20** [P1] Test (SC-03): 900-candidate centre cancels; nobody else moves; assignments diff exactly equals the cancelled set
- [ ] **ALC-21** [P1] Property-based test: random sequences of {run, cancel centre, reduce capacity, rerun} keep INV-2/INV-3
- [ ] **ALC-22** [P2] District distance table support for overflow; scribe-slot assignment visible in the output

## 14. `parikshahub_admitcard_svc` — admit cards, runs, priority lanes (ADM)

- [ ] **ADM-01** [P0] Schema: `cards` (candidate, version, status `PENDING|ISSUED|SUPERSEDED|WITHDRAWN`, `inputs_hash`, object key), `generation_runs`, `run_partitions`, `jobs`
  > PARTIAL: `migrations/001_init.sql` created with single-ISSUED partial index; awaiting Compose verification.
- [ ] **ADM-02** [P0] Card identity = hash of inputs (seat assignment version, photo version, details version, template version); `UNIQUE(candidate, inputs_hash)` → regeneration is idempotent
  > PARTIAL: Implemented & unit tested; awaiting Compose verification.
- [ ] **ADM-03** [P0] Deterministic write-once object key `cards/{exam}/{candidate}/{inputs_hash}.pdf`; PDFs only in object storage
  > PARTIAL: Implemented via `@parikshahub/storage` `StorageKeys.admitCard`; awaiting MinIO runtime check.
- [ ] **ADM-04** [P0] PDF render (pdfkit): photo, name, roll no, centre, shift, seat, instructions, QR
  > PARTIAL: `renderAdmitCardPdf` implemented & verified (`%PDF` header); awaiting Compose verification.
- [ ] **ADM-05** [P0] QR token: Ed25519-signed `{cardId, candidate, version, kid}`; verify URL `/v/{token}`
  > PARTIAL: Implemented & signature-verified in `admitcard.test.ts`; awaiting Compose verification.
- [ ] **ADM-06** [P0] **Bulk run coordinator**: split candidates into chunks, publish chunk messages to the **bulk lane**, track progress per partition
  > PARTIAL: Partitioned coordinator implemented & tested; RabbitMQ bulk lane wiring pending Compose.
- [ ] **ADM-07** [P0] Chunk **lease + heartbeat**; sweeper requeues expired leases; worker acks only after commit
  > PARTIAL: Lease, heartbeat, and sweeper implemented & tested with VirtualClock; awaiting Compose verification.
- [ ] **ADM-08** [P0] **Completeness check**: expected count == issued count with no duplicates before `admitcard.run.completed.v1` (SC-04)
  > PARTIAL: Implemented & unit tested; awaiting Compose verification.
- [ ] **ADM-09** [P0] Test (SC-04): kill a worker halfway, run still finishes: no gaps, no duplicates (asserted by SQL)
  > PARTIAL: Simulated worker crash recovery passes in `admitcard.test.ts`; awaiting live container kill test in Compose.
- [ ] **ADM-10** [P1] **Priority lanes**: `render.urgent` and `render.bulk` queues; dedicated urgent workers; test that an urgent job finishes while a ≥1 lakh bulk backlog exists
- [ ] **ADM-11** [P1] Photo update → single-candidate request on the **urgent lane**; supersede old version; collapse repeated requests (latest wins) — SC-05
- [ ] **ADM-12** [P1] Seat change / centre cancellation → immediately mark the old card `SUPERSEDED` (emit `admitcard.card.invalidated.v1` **before** the new card exists), then enqueue urgent regeneration — SC-03
- [ ] **ADM-13** [P1] Withdrawal flow (fraud/duplicate) → `WITHDRAWN` + event
- [ ] **ADM-14** [P1] Download endpoint: presigned short-TTL URL for **own card only**; if not ready return `{state, position, run %, ETA}`; **never render on request** — SC-06
- [ ] **ADM-15** [P1] Progress/ETA from run progress + queue depth; states `NOT_STARTED / QUEUED / RENDERING / READY / SUPERSEDED`
- [ ] **ADM-16** [P1] Back-pressure when object store is slow: worker pauses, backoff, circuit breaker
- [ ] **ADM-17** [P1] Poison cards (e.g. missing photo) → DLQ with reason + candidate flagged + ops visibility
- [ ] **ADM-18** [P1] Run controls: resume, pause, cancel; scheduled start via `Clock`
- [ ] **ADM-19** [P1] Template versioning; bilingual (English + one regional language) option
- [ ] **ADM-20** [P1] `/internal/invariants`: ≤1 `ISSUED` card per candidate; every `ISSUED` has an object; superseded never shown as valid
- [ ] **ADM-21** [P2] Property-based test: random kills/redeliveries of chunk messages never yield gaps or duplicates
- [ ] **ADM-22** [P2] Metrics: render rate, queue depth per lane, p95 render time, lease expiries

---
## 15. `parikshahub_scanning_svc` — hub uploads, OMR, review queue (SCN)

- [ ] **SCN-01** [P0] Schema: hubs, batches (manifest, status), batch_items, sheets (**unique `sheet_serial`**, sha256, object key, status), upload sessions, review tasks, quarantine
  > PARTIAL: `migrations/001_init.sql` created with `UNIQUE(sheet_serial)`; awaiting Compose verification.
- [ ] **SCN-02** [P0] Create batch with a **manifest** (batch id, hub id, item count, per-item sha256 + size); idempotent on (hub id, batch id)
  > PARTIAL: Implemented & unit tested; awaiting Compose verification.
- [ ] **SCN-03** [P0] **Resumable per-file upload** (S3 multipart via presigned URLs or offset-based PATCH): `HEAD`/status returns received offset; resume after a break; final sha256 verified
  > PARTIAL: Offset-based `HEAD`/`PATCH` resumable upload + SHA-256 verification implemented & tested; awaiting Compose verification.
- [ ] **SCN-04** [P0] Batch commit verifies every manifest item is present with matching checksum; idempotent; partial commit rejected with a missing-items list
  > PARTIAL: Implemented & tested (`409` on incomplete commit); awaiting Compose verification.
- [ ] **SCN-05** [P0] Same batch uploaded twice → second is a no-op returning the first result; identical content under a new batch id dedupes by sha256 + serial
  > PARTIAL: Implemented & tested; awaiting Compose verification.
- [ ] **SCN-06** [P0] Sheet identity rule D-18: same serial + same hash = no-op; same serial + different hash = keep first, record conflict, route to review, never overwrite
  > PARTIAL: Implemented (`D-18`); awaiting Compose verification.
- [ ] **SCN-07** [P0] Emit `scanning.sheet.stored.v1` **exactly once per sheet** (unique constraint + outbox)
  > PARTIAL: Implemented & tested; awaiting Compose verification.
- [ ] **SCN-08** [P0] Sheet-reader (OMR) worker: decode image → serial + answers[150] with per-question and sheet confidence → `scanning.sheet.read.v1`
  > PARTIAL: Implemented & tested; awaiting Compose verification.
- [ ] **SCN-09** [P0] Test (SC-07): break an upload at 40%, resume, finish; another hub uploads the same batch twice → one stored copy each, no loss, no double scoring
  > PARTIAL: Passes in `scanning.test.ts`; awaiting scenario runner integration (`TST-04`).
- [ ] **SCN-10** [P1] Unreadable criteria (low confidence, unreadable serial, too many ambiguous marks, skew) → `scanning.sheet.needs-review.v1` and a review task
- [ ] **SCN-11** [P1] Corrupt-image handling: validator worker moves to **quarantine** without retry-looping, **never blocks the messages behind it**, raises an ops notification and tells the hub (SC-16)
  > PARTIAL: Quarantine without blocking behind-queue sheets tested in `scanning.test.ts`; ops alert wiring pending notification svc.
- [ ] **SCN-12** [P1] Review queue: tasks carry image + machine guess; **claim with lease and expiry**; reviewer submits corrected answers → `scanning.sheet.review-completed.v1`
- [ ] **SCN-13** [P1] Review prioritisation: sheets that block shift closure first; SLA/age metrics; bulk assignment
- [ ] **SCN-14** [P1] Test (SC-08): 3,000 unreadable sheets go to the queue, the rest of the scoring proceeds; policy D-09 (normalisation and publication wait, scoring does not) is asserted
- [ ] **SCN-15** [P1] Centre-shift reconciliation: present count (from attendance) vs sheets received; discrepancies listed and block closure until resolved
- [ ] **SCN-16** [P1] Hub status API: batch progress, missing items, resume hints
- [ ] **SCN-17** [P1] Back-pressure: per-hub quotas, `429 + Retry-After`, bounded concurrent multipart sessions
- [ ] **SCN-18** [P1] Image access control: only reviewers and system workers; candidate's own sheet via short-lived signed URL (P2); nobody sees another candidate's sheet (INV-10)
- [ ] **SCN-19** [P1] Poison policy: permanent failures → DLQ with reason + replay tool; transient → backoff
- [ ] **SCN-20** [P1] `/internal/invariants`: no sheet lost (every manifest item present or flagged), no duplicate serial
- [ ] **SCN-21** [P2] Double-entry review for disputed sheets (two reviewers must agree)
- [ ] **SCN-22** [P2] Property-based test: random interleavings of {start, break, resume, duplicate batch, corrupt, redeliver} never lose or duplicate a sheet (INV-4)
- [ ] **SCN-23** [P2] Server-side encryption + immutable retention for sheet images

## 16. `parikshahub_attendance_svc` — centre attendance, offline sync (ATT)

- [ ] **ATT-01** [P1] Schema: append-only `attendance_events` (centre, shift, candidate, status, eventTime, receivedAt, centreSeq), derived `attendance_state`
  > PARTIAL: `migrations/001_init.sql` created for `attendance_events`, `attendance_current`, and closures; awaiting Compose verification.
- [ ] **ATT-02** [P1] Bulk sync API from centres; idempotent on (centre, centreSeq); accepts hours-late and out-of-order uploads
  > PARTIAL: `POST /attendance/sync` + idempotency implemented & tested (`attendance.test.ts`); awaiting Compose verification.
- [ ] **ATT-03** [P1] Deterministic fold of events (D-19); emit `attendance.candidate.marked.v1` only when state actually changes
  > PARTIAL: Deterministic D-19 fold (tie favors `PRESENT`) implemented & tested; awaiting Compose verification.
- [ ] **ATT-04** [P1] Validate candidate belongs to that centre-shift (using replicated allocation data); anomalies queue
- [ ] **ATT-05** [P1] Centre-shift closure `attendance.centre-shift.closed.v1`; controller waiver (audited)
  > PARTIAL: `closeCentreShift` + closure event implemented; awaiting Compose verification.
- [ ] **ATT-06** [P2] Consume `scanning.sheet.stored.v1`; sheet for an ABSENT candidate → `attendance.anomaly.sheet-for-absent.v1`
  > PARTIAL: `evaluateScannedSheet` anomaly logic implemented & tested; RabbitMQ consumer loop pending Compose.
- [ ] **ATT-07** [P2] Late PRESENT arrives → flag cleared → scoring releases the withheld sheet
  > PARTIAL: Verified in `attendance.test.ts`; Compose integration pending.
- [ ] **ATT-08** [P2] Controller override with reason; attendance statistics per centre
- [ ] **ATT-09** [P2] Test (SC-15): attendance hours late and out of order; sheet for absent candidate flagged not scored; later correction releases it
- [ ] **ATT-10** [P2] Property-based test: any permutation of the same attendance events folds to the same final state

## 17. `parikshahub_answerkey_svc` — key sets, objections (KEY)

- [ ] **KEY-01** [P0] Schema: papers (per shift), questions, **key_sets** (version, kind `PROVISIONAL|REVISED|FINAL`, status, content hash), `key_items` (accepted answers[], `ACTIVE|DROPPED`, rationale), `key_changes`, objections
  > PARTIAL: `migrations/001_init.sql` created; awaiting Compose verification.
- [ ] **KEY-02** [P0] **A KeySet version covers all three papers atomically** (D-11); published versions immutable; change = new version
  > PARTIAL: Implemented & tested (`validatePapers` + immutability check); awaiting Compose verification.
- [ ] **KEY-03** [P0] Rules: multi-correct (any accepted), dropped (everyone +1), validation (accepted ⊆ options, ≥1 unless dropped)
  > PARTIAL: Implemented & unit tested; awaiting Compose verification.
- [ ] **KEY-04** [P0] Publish `answerkey.version.published.v1` carrying the full key content + diff manifest versus the previous version
  > PARTIAL: Implemented & tested; awaiting Compose verification.
- [ ] **KEY-05** [P1] Workflow: expert drafts → second expert approves (four-eyes) → scheduled publish via `Clock`
- [ ] **KEY-06** [P1] Objection window opens/closes by `Clock`; `answerkey.version.finalised.v1` declares the final KeySet
- [ ] **KEY-07** [P1] Create objections from `payment.objection-fee.settled.v1` (idempotent per line id); late-paid objections auto-rejected with refund trigger
- [ ] **KEY-08** [P1] Expert review view: objections **grouped per question** with counts and claimed answers
- [ ] **KEY-09** [P1] Decision per question: uphold with new accepted set / drop / reject → objection outcome by D-12 → `answerkey.objection.decided.v1` per objection
- [ ] **KEY-10** [P1] Candidate APIs: view own objections and status, view published keys
- [ ] **KEY-11** [P1] Test (SC-09): 12,000 paid objections, upheld ones refunded exactly once, rejected ones not at all
- [ ] **KEY-12** [P0] Test (SC-10, key side): revision changes 3 answers and drops 1; diff manifest exact
  > PARTIAL: Passes in `answerkey.test.ts`; awaiting scenario runner (`TST-04`).
- [ ] **KEY-13** [P2] Governance for post-final key corrections (chairman approval)
- [ ] **KEY-14** [P1] `/internal/invariants`: published KeySets immutable (hash recomputation equals stored hash)

## 18. `parikshahub_scoring_svc` — scoring and rescoring (SCR)

- [ ] **SCR-01** [P0] Schema: `sheet_answers` (compact answers + answers_version), `scores` (sheet, keySetVersion, answers_version, raw quarter-marks, correct/wrong/blank counts, dropped credit, input hash), `rescore_runs`, `rescore_chunks`; **UNIQUE(sheet, keySetVersion, answers_version)**
  > PARTIAL: `migrations/001_init.sql` created with tuple uniqueness; awaiting Compose verification.
- [ ] **SCR-02** [P0] Pure scoring function in `@parikshahub/marks` (+4/−1/0, dropped = +4, multi-accept) with exhaustive unit tests
  > PARTIAL: Implemented & tested in `@parikshahub/marks`; awaiting Compose `tools test` run.
- [ ] **SCR-03** [P0] Score worker consumes `sheet.read` / `review-completed`; idempotent; per-sheet transaction; emits `scoring.sheet.scored.v1`
  > PARTIAL: `ingestSheetAnswers` + idempotent scoring implemented; RabbitMQ consumer wiring pending Compose.
- [ ] **SCR-04** [P0] Local replica of KeySets from events (no calls to answerkey svc)
  > PARTIAL: Local KeySet replica implemented & tested; awaiting Compose verification.
- [ ] **SCR-05** [P0] Store per-question outcome vector to enable explanations
  > PARTIAL: Outcome vector & per-question rescore diffs implemented; awaiting Compose verification.
- [ ] **SCR-06** [P0] Provenance API: every score → sheet image (object key + sha256) + KeySet version + hash + scoring version + answers version (INV-5)
  > PARTIAL: `GET /scoring/provenance/:applicantId` implemented & tested; awaiting Compose verification.
- [ ] **SCR-07** [P0] **Rescore orchestrator**: on finalised/published KeySet create `rescore_run` → split into chunks → chunk messages → idempotent chunk worker with checkpoints → completion check (scores at version == sheets) → `scoring.rescore.completed.v1`
  > PARTIAL: Chunked leased rescore orchestrator & completion check implemented & tested; awaiting Compose verification.
- [ ] **SCR-08** [P0] Test (SC-10): every affected sheet re-scored; stats recomputed; per-candidate explanation available
  > PARTIAL: Passes in `scoring.test.ts`; awaiting scenario runner integration (`TST-04`).
- [ ] **SCR-09** [P1] Chunk **lease + heartbeat**, redelivery safe, resume after crash (SC-11): kill the worker mid-rescore of 3 lakh sheets → finishes, no duplicates, no gaps
- [ ] **SCR-10** [P1] Per-sheet **diff record** (question, old outcome, new outcome, delta) for sheets whose result changed
- [ ] **SCR-11** [P1] Withhold logic: absent candidate or unresolved conflict → `scoring.sheet.withheld.v1`, not scored
- [ ] **SCR-12** [P1] `scoring.completeness.reported.v1` per shift: scored / pending-review / withheld / quarantined / expected
- [ ] **SCR-13** [P1] Bounded concurrency + batched writes; back-pressure to avoid DB overload
- [ ] **SCR-14** [P1] Partition `scores` by hash or shift for scale
- [ ] **SCR-15** [P1] Re-score when a reviewer corrects answers after scoring (new `answers_version`)
- [ ] **SCR-16** [P1] `/internal/invariants`: no sheet scored twice for the same (key, answers) version; every sheet has a score at the final KeySet or a recorded reason
- [ ] **SCR-17** [P2] Property-based test: random redelivery/duplication/ordering of scoring and rescoring messages → exactly one score per (sheet, key, answers) (INV-4)
- [ ] **SCR-18** [P3] Incremental "affected-only" rescoring optimisation (default remains full deterministic rescore)

## 19. `parikshahub_merit_svc` — normalisation, ranking, selection (MRT)

- [ ] **MRT-01** [P0] Schema: `norm_runs`, `shift_stats`, `normalised_marks`, `rank_lists` (content hash), `ranks`, `selections`, `policies` (versioned)
  > PARTIAL: `migrations/001_init.sql` created; awaiting Compose verification.
- [ ] **MRT-02** [P0] Normalisation **policy as versioned data** (`norm_v1`: SD type, pooling, rounding, tie-breakers), interpreted — never hard-coded
  > PARTIAL: Policy table & runtime interpreter implemented; awaiting Compose verification.
- [ ] **MRT-03** [P0] Preconditions (D-09): refuse unless every sheet in every shift is terminal for the final KeySet and attendance is closed
  > PARTIAL: Implemented & unit tested (`merit.test.ts`); awaiting Compose verification.
- [ ] **MRT-04** [P0] Stats via exact integer sums (n, Σx, Σx²) per shift and overall (BigInt/`decimal.js`); map-reduce friendly; deterministic regardless of order
  > PARTIAL: Implemented & property-tested (`merit.test.ts`); awaiting Compose verification.
- [ ] **MRT-05** [P0] `normalised = (raw − shift mean) ÷ shift SD × overall SD + overall mean`, decimal arithmetic, round half-up to 2 dp at the end; zero-variance guard
  > PARTIAL: Implemented & tested in `@parikshahub/marks` + `merit_svc`; awaiting Compose verification.
- [ ] **MRT-06** [P0] Property tests vs an independent rational-arithmetic reference
  > PARTIAL: Permutation invariance property tests pass; independent rational oracle comparison pending.
- [ ] **MRT-07** [P0] Emit `merit.normalisation.completed.v1` with policy version, stats, and a content hash
  > PARTIAL: Implemented & tested; awaiting Compose verification.
- [ ] **MRT-08** [P1] Ranking: normalised desc → fewer wrong answers → earlier DOB → shared rank for exact ties (D-23); deterministic display order by roll no
  > PARTIAL: Implemented & unit tested; awaiting Compose verification.
- [ ] **MRT-09** [P1] Selection per post with vacancies (serial dictatorship over ranked post choices); reservation categories configurable (P2)
  > PARTIAL: Serial dictatorship selection implemented & tested; reservation categories pending.
- [ ] **MRT-10** [P1] Immutable merit versions; `merit.ranklist.built.v1` and `merit.selection.decided.v1` with hashes
- [ ] **MRT-11** [P1] Per-candidate **calculation breakdown** (raw, shift mean/SD, overall mean/SD, formula, result, rank) for helpdesk and candidate
- [ ] **MRT-12** [P2] **Rebuild merit list from history**: CLI + endpoint replays `scoring.sheet.scored.v1` (final key) and candidate attributes from the audit ledger → same pure function → compare content hash with the published list (SC-18)
- [ ] **MRT-13** [P2] Corrected normalisation (new policy or data fix) → new norm run → rank-diff report → handed to results as a revision (SC-14)
- [ ] **MRT-14** [P2] Rank-movement report between merit versions
- [ ] **MRT-15** [P1] Tests: known vectors, rounding edge cases (half-way values), zero SD, all ties, permutation invariance, 9 lakh-scale run

## 20. `parikshahub_results_svc` — publication, revisions, pipelines (RES)

- [ ] **RES-01** [P0] Schema: `result_sets`, `result_revisions` (number, parent, reason, content hash, previous hash, status, publishAt), `result_items`, `publication_gates`, `pipeline_runs`
  > PARTIAL: `migrations/001_init.sql` created with immutability trigger (`INV-07`); awaiting Compose verification.
- [ ] **RES-02** [P0] **Publication gate evaluator** (INV-6): all sheets scored against the **final** KeySet, zero pending review / unresolved withheld, attendance closed, norm run on the same KeySet, merit list built; returns evidence; any failure blocks
  > PARTIAL: Implemented & tested (`results.test.ts`); awaiting Compose verification.
- [ ] **RES-03** [P0] Stage a revision as `STAGED` (hidden), content-hashed, written to object storage as compressed shards
  > PARTIAL: Gzip shard staging + hash chain implemented & tested; awaiting MinIO Compose verification.
- [ ] **RES-04** [P0] Scheduled publication by a scheduler worker using `Clock`; flips a **single `release_pointer`**; emits `results.result-set.published.v1`; exactly once even with multiple scheduler replicas (advisory lock + unique fire row)
  > PARTIAL: Clock-driven scheduler & single-flip pointer implemented & tested; multi-replica advisory lock verification pending Compose.
- [ ] **RES-05** [P1] Pre-warm: tells query svc to load the staged revision into its hidden keys before T; verify counts and hash
  > PARTIAL: `prewarmStagedResults` implemented in `query_svc`; cross-service RabbitMQ/HTTP pre-warm trigger pending Compose.
- [ ] **RES-06** [P1] Test (SC-12): with a virtual clock, nothing readable at T−1 s, everything readable at T for all replicas
  > PARTIAL: Verified in `query.test.ts`; multi-replica Compose test pending.
- [ ] **RES-07** [P1] **Revision flow** (`POST /revisions` {reason, basis}) → gates → stage → publish → `results.revision.published.v1` with affected-department scoping
- [ ] **RES-08** [P1] Immutability: DB triggers deny UPDATE/DELETE on published rows; hash-chain verify endpoint (INV-7)
- [ ] **RES-09** [P1] Chairman four-eyes approval before publish; audited
- [ ] **RES-10** [P1] Candidate-facing **"why did my marks change"** document per revision: key-driven delta (questions), normalisation delta (shift stats before/after), rank delta, reason text
- [ ] **RES-11** [P1] **Pipeline process manager** for revised key → rescore → renormalise → rank → stage → approval → publish: persisted state machine, step timeouts, retries, failure ⇒ stays at the failed step with **previous revision still live**, alert, manual resume/abort, compensations
- [ ] **RES-12** [P1] Withdrawal of a revision = a new revision (never delete)
- [ ] **RES-13** [P1] Result-day pre-flight checklist API (warm caches, notification plan ready, department endpoints probed, gates green)
- [ ] **RES-14** [P2] Test (SC-14): wrong normalisation found after publication → corrected revision r2, ranks change, departments notified (incl. one down for a day)
- [ ] **RES-15** [P2] Staged shards encrypted; key released at T (defence in depth for "nobody sees before the minute")
- [ ] **RES-16** [P2] Signed official exports (detached Ed25519 signature)
- [ ] **RES-17** [P1] Tests: gate matrix, concurrent publish, double scheduler, revision immutability, tamper detection

---
## 21. `parikshahub_notification_svc` — channels, rate limits, no duplicates (NTF)

- [ ] **NTF-01** [P1] Schema: `notification_requests` (candidate, type, subject ref, dedupe key), `deliveries` (**UNIQUE(request, channel)**, state, attempts, vendor ref, client ref, timestamps), contacts replica, versioned templates
  > PARTIAL: `migrations/001_init.sql` created with `UNIQUE(request_id, channel)`; awaiting Compose verification.
- [ ] **NTF-02** [P1] Fan-out planner: on result published / revision published, plan one request per candidate in chunks (9 lakh), idempotent on dedupe key
  > PARTIAL: Idempotent `planNotification` implemented & tested (`notification.test.ts`); RabbitMQ event consumer pending Compose.
- [ ] **NTF-03** [P1] Config-driven **channel waterfall** (D-15): email (all) + WhatsApp (opted-in, budget-capped) + SMS (throttled), each with an ack deadline and an escalation target
  > PARTIAL: Configurable waterfall with WhatsApp opt-in check & ack deadlines verified in `notification.test.ts`; budget cap tuning pending.
- [ ] **NTF-04** [P1] Distributed **token-bucket** per vendor in `redis-state` (SMS 100/s with headroom) shared by all replicas; adaptive back-off on vendor 429/5xx; circuit breaker
  > PARTIAL: 100/s SMS throttle + failure handling tested against `sim_sms_svc`; shared Redis Lua script pending Compose.
- [ ] **NTF-05** [P1] Send state machine (D-16): unique insert → `SENDING` committed → vendor call with client ref → `SENT/FAILED`; crash in `SENDING` = `UNKNOWN` → reconcile by client ref, else **never resend on that channel**, escalate
  > PARTIAL: `SENDING` -> `UNKNOWN` -> next-channel escalation implemented & verified (`notification.test.ts`).
- [ ] **NTF-06** [P1] Receipt webhooks: handle late, duplicate, out-of-order receipts (monotonic state); WhatsApp's late receipts tolerated by per-channel deadlines
  > PARTIAL: Monotonic `applyReceipt` implemented & verified with duplicate/out-of-order receipts.
- [ ] **NTF-07** [P1] **Unreached sweeper**: `SENT` without `DELIVERED` past the deadline (the silent 2% drop) → create the next-channel delivery
  > PARTIAL: `sweepUnreached` implemented & verified with VirtualClock.
- [ ] **NTF-08** [P1] **Coverage check** after a campaign: every candidate has ≥1 delivered/acknowledged channel (INV-9); unreached list with last-resort path (portal inbox + email + helpdesk list)
  > PARTIAL: Portal fallback + `checkInvariants` INV-09 verified (`notification.test.ts`).
- [ ] **NTF-09** [P1] Other notification types: seat assigned, admit card ready/reissued (centre cancellation ⇒ **once**), objection outcome, result published, revision published; per-type channel policy
- [ ] **NTF-10** [P1] Dedupe window per (candidate, type, subject, channel); redelivered events cause no second send
- [ ] **NTF-11** [P1] Test (SC-13): 9 lakh messages via a 100/s vendor that drops 2%; unreached found and reached another way; **zero duplicates per channel**
- [ ] **NTF-12** [P1] Campaign dashboard APIs: progress per channel, drop rate, ETA, cost estimate; pause/resume/cancel; runtime throttle changes
- [ ] **NTF-13** [P1] DLQ + replay tool; poison templates isolated
- [ ] **NTF-14** [P2] Templates: versioned, localised, placeholder-validated, **no PII in logs**
- [ ] **NTF-15** [P2] Opt-out / DND handling; per-channel cost accounting
- [ ] **NTF-16** [P1] `/internal/invariants`: ≤1 delivery per (request, channel); every candidate covered after a campaign
- [ ] **NTF-17** [P2] Property-based test: random vendor drops, duplicate receipts, crashes, redeliveries → no duplicate per channel, coverage preserved (INV-9)

## 22. `parikshahub_department_svc` — signed notifications and catch-up (DEP)

- [ ] **DEP-01** [P1] Schema: departments (posts), endpoints, **per-department feed** (`seq` gap-free), deliveries, acks
  > PARTIAL: `migrations/001_init.sql` created with `UNIQUE(department_id, seq)`; awaiting Compose verification.
- [ ] **DEP-02** [P1] Platform Ed25519 signing key with `kid`, public JWKS endpoint, rotation with overlap window
  > PARTIAL: Ed25519 key rotation + JWKS endpoint implemented & tested (`department.test.ts`).
- [ ] **DEP-03** [P1] Consume `merit.selection.decided.v1` / `results.revision.published.v1`; compute each department's impact set; append to its feed with **strictly monotonic seq** (per-department counter row lock)
  > PARTIAL: `appendFeedEvent` monotonic seq implemented; RabbitMQ consumer pending Compose.
- [ ] **DEP-04** [P1] Dispatcher: **one ordered stream per department**, at-least-once, exponential backoff + jitter, multi-day retry horizon, circuit breaker per department; one slow department never blocks others
  > PARTIAL: Per-department ordered dispatcher verified across downtime recovery (`department.test.ts`).
- [ ] **DEP-05** [P1] Webhook contract: headers `X-ParikshaHub-Key-Id`, `X-ParikshaHub-Timestamp`, `X-ParikshaHub-Signature`, `X-ParikshaHub-Delivery-Id`, `X-ParikshaHub-Seq`; body `{type, revision, changes[], prevSeq}`; replay window ±5 min; idempotent by delivery id
  > PARTIAL: Exact webhook headers, payload & Ed25519 signing verified against `sim_department_svc`.
- [ ] **DEP-06** [P1] **Catch-up API** `GET /dept/feed?after=<seq>&limit=` and `GET /dept/selections?revision=latest&cursor=` + signed snapshot; `POST /dept/ack`
  > PARTIAL: `GET /dept/feed?after=&limit=` & `POST /dept/ack` implemented; `/dept/selections` pending Compose.
- [ ] **DEP-07** [P1] Gap/unacked detection → alert and escalate to ops
- [ ] **DEP-08** [P1] Selection diff packaging per revision: ADDED / REMOVED / CHANGED (rank, post) scoped to the department's posts, with reason and revision link
  > PARTIAL: `ADDED`/`REMOVED`/`CHANGED` diff packaging implemented.
- [ ] **DEP-09** [P1] Department portal APIs: selected list, revision history, delivery status
- [ ] **DEP-10** [P1] Documented **how a department verifies a notification** (steps + code sample) in `docs/events.md`
  > PARTIAL: Verification steps & Node.js verifier sample documented in `docs/events.md` and exercised against `sim_department_svc`; awaiting full Compose test.
- [ ] **DEP-11** [P2] Test (SC-14): department endpoint down for a (virtual) day → full recovery in order, no gaps, signatures valid
- [ ] **DEP-12** [P2] Data minimisation: only fields needed per department; documented exception to INV-10 (departments see only selected candidates of their posts)
- [ ] **DEP-13** [P2] Tests: tampered body rejected, replayed delivery id ignored, out-of-order resend handled via seq

## 23. `parikshahub_query_svc` — read models: lookups, QR checks, admit-card status (QRY)

- [ ] **QRY-01** [P0] Own Postgres (`parikshahub_query`) + Redis; **no synchronous calls to any other service**
  > PARTIAL: Zero upstream HTTP/DB calls enforced; Compose runtime check pending.
- [ ] **QRY-02** [P0] Projection framework: consume events (inbox dedupe, `aggregateVersion` ordering, upcasters), idempotent upserts into read tables and Redis docs, checkpoint per projection
  > PARTIAL: Idempotent `applyEvent` projection implemented & tested; RabbitMQ consumer loop pending Compose.
- [ ] **QRY-03** [P0] Projections: application status, seat + admit-card status/download pointer, QR verify, result lookup (current revision + revision history), explanation docs
  > PARTIAL: Core P0 projections implemented; explanation doc projection pending.
- [ ] **QRY-04** [P1] **Result lookup** by roll no + DOB (hashed compare, constant time); same response for not-found vs wrong DOB; returns only the caller's own data (INV-10)
  > PARTIAL: Implemented & tested (`query.test.ts`); awaiting Compose verification.
- [ ] **QRY-05** [P1] **Embargo-aware serving**: reads `release_pointer` (Redis + short in-process TTL via pub/sub invalidation) **and** `Clock`; before T returns "not yet" with no data; flips for all replicas within ≤1 s of T
  > PARTIAL: Pointer + Clock embargo gate implemented & tested; multi-replica pub/sub pending Compose.
- [ ] **QRY-06** [P1] Hot path: in-process LRU, Redis pipelining, precomputed JSON bytes, compression, keep-alive, load shedding (`503` + `Retry-After`), request coalescing
- [ ] **QRY-07** [P1] Pre-warm loader for the staged revision (hidden keys) with count/hash verification
- [ ] **QRY-08** [P1] Test (SC-12): **stop scoring, merit, results, notification services — lookups keep working at peak**
- [ ] **QRY-09** [P1] **Rebuild**: truncate/blue-green → replay history from the audit ledger → catch up → swap, without downtime
- [ ] **QRY-10** [P1] QR verify endpoint: local signature check + current status from projection; response = validity + masked minimal data (no photo/DOB); `VALID | SUPERSEDED | WITHDRAWN | UNKNOWN`
  > PARTIAL: Implemented & tested (`query.test.ts`); awaiting Compose verification.
- [ ] **QRY-11** [P1] Invalidation propagation: `admitcard.card.invalidated.v1` updates the projection immediately; **measured lag documented** (INV-8)
  > PARTIAL: Immediate projection update implemented & tested; Compose lag measurement pending.
- [ ] **QRY-12** [P1] Projection-lag metric, `x-parikshahub-projected-at` freshness header, alert on lag
- [ ] **QRY-13** [P1] Helpdesk 360 view: admit-card status, payment state, notification status, mark-change explanation (role-gated, masked PII, access audited)
- [ ] **QRY-14** [P1] SSE/polling endpoint for candidate progress
- [ ] **QRY-15** [P2] Degraded modes: Redis down → Postgres fallback with stricter rate limits; Postgres down → Redis-only for hot keys
- [ ] **QRY-16** [P2] Property-based test: **rebuilt read model equals live read model** for any event sequence; out-of-order and stale events ignored
  > PARTIAL: Verified duplicate/replayed rebuild convergence with `fast-check` in `property_invariants.test.ts`; Compose integration pending.
- [ ] **QRY-17** [P3] Static fallback: result shards served straight from object storage if everything else is down

## 24. `parikshahub_audit_svc` — history ledger and traces (AUD)

- [ ] **AUD-01** [P1] Durable queue bound to `#` on `parikshahub.events`; idempotent append into `event_log` (global seq, event id unique, raw payload with its original version, correlation/causation ids, `prev_hash`, `hash`)
  > PARTIAL: `migrations/001_init.sql` created (`event_log` immutability trigger) + idempotent `appendEvent`; RabbitMQ `#` consumer pending Compose.
- [ ] **AUD-02** [P1] Hash chain + periodic Merkle seal; verify endpoint; tamper test (INV-7)
  > PARTIAL: SHA-256 hash chain, Merkle root, `GET /audit/verify`, and tamper detection verified (`audit.test.ts`).
- [ ] **AUD-03** [P1] **Replay API** (NDJSON, cursor, filter by type/aggregate/time) used by query rebuild and merit rebuild
  > PARTIAL: `GET /audit/replay` NDJSON streaming implemented & verified (`audit.test.ts`).
- [ ] **AUD-04** [P2] **Trace API** `GET /trace/:correlationId` → causal tree across services (events + job runs); workers register job runs (start/finish/heartbeat) so jobs are traceable too
- [ ] **AUD-05** [P2] Entity timeline `GET /timeline/candidate/:id` for helpdesk with role-based redaction
- [ ] **AUD-06** [P2] Per-producer sequence gap detection → alert
- [ ] **AUD-07** [P2] Partitioned storage (monthly/hash), compression, retention policy
- [ ] **AUD-08** [P2] Ingest-at-scale test (millions of events) and replay-completeness test

## 25. `parikshahub_control_svc` — clock, exam config, seeding, fault control (CTL)

- [ ] **CTL-01** [P0] **Virtual clock**: `GET /clock`, `POST /clock/set|advance|freeze|resume` (sysops only; disabled by flag in a strict-prod mode); state in `redis-state`; `control.clock.changed.v1` + pub/sub; `RemoteClock` clients converge ≤250 ms
  > PARTIAL: Implemented + unit tested; awaiting Compose runtime verification.
- [ ] **CTL-02** [P0] **Exam configuration** (versioned): exam cycle, 3 shifts over 2 days, fee, windows (application, correction, allocation freeze, admit release, objection window, **result announce minute**) → `control.exam-config.published.v1`
  > PARTIAL: Implemented + unit tested; awaiting Compose runtime verification.
- [ ] **CTL-03** [P0] Reference catalogue: 30 districts, 450 centres (200–1,200 seats), posts, ~40 departments, reservation categories
  > PARTIAL: Implemented + verified exact counts (30/450/3200/40); awaiting Compose runtime verification.
- [ ] **CTL-04** [P0] **Deterministic seed generator** (own seeded PRNG): applicants, preferences, accessibility needs, centres, capacities; scales 1k / 10k / 1 lakh / 9 lakh; drives real APIs/events, not DB backdoors
  > PARTIAL: Seeded dataset & hash verified; HTTP/event driving across downstream services pending domain services.
- [ ] **CTL-05** [P1] Isolated **exam cycle per scenario run** so runs don't contaminate each other; reset/clean endpoint
- [ ] **CTL-06** [P1] Fault-injection control plane: proxy to simulator switches; list/kill/restart components via the ops sidecar; chaos schedule
- [ ] **CTL-07** [P1] Feature flags: maintenance mode, read-only mode
  > PARTIAL: `GET /flags` and `POST /flags` persisted in `redis-state` (`ctl:flags:snapshot`) implemented & tested in `control_svc` (`control.test.ts`); Compose check pending.
- [ ] **CTL-08** [P1] System status aggregator: service health, queue depths (RabbitMQ API), consumer lag, DLQ sizes
- [ ] **CTL-09** [P1] Queue admin with guardrails: inspect DLQ, replay selected messages, purge with confirmation — all audited
- [ ] **CTL-10** [P1] Runbook actions: trigger allocation, admit-card run, scoring, rescoring (calls owner APIs)
- [ ] **CTL-11** [P1] **Invariant monitor**: periodically calls every service's `/internal/invariants`, shows results, exports `invariant_violations_total` metric
- [ ] **CTL-12** [P2] Environment snapshot/restore for repeatable scenario starts
- [ ] **CTL-13** [P1] Tests: clock jump forward/back safety, config version propagation, seed determinism (same seed → same dataset hash)

---

## 26. SIMULATORS (SIM) — each with a control API (`/__sim/*`), seeded determinism, metrics, request log

### 26a. `parikshahub_sim_payment_svc`
- [ ] **SIM-PAY-01** [P0] Create order, hosted "pay" page stub, status query, refund API with idempotency reference, settlement report
  > PARTIAL: Order, status, refund, callback payload APIs implemented; awaiting Compose verification.
- [ ] **SIM-PAY-02** [P0] Callback sender with switches: delay, **duplicate**, **late by N minutes**, out of order, bad signature
  > PARTIAL: Switches implemented & tested; awaiting Compose verification.
- [ ] **SIM-PAY-03** [P0] Switches: timeout next N calls, failure rate, latency, **status query disagrees with callback**, refund timeout
  > PARTIAL: Timeout, status disagreement, and refund timeout switches implemented & tested.
- [ ] **SIM-PAY-04** [P1] Request log API for assertions (count charges per merchant order id)
- [ ] **SIM-PAY-05** [P1] Tests for each switch

### 26b. `parikshahub_sim_sms_svc`
- [ ] **SIM-SMS-01** [P1] Accepts ≤100 msgs/s (returns 429 above, token bucket), **silently drops a seeded 2%**, delivery receipts with delay, duplicate/out-of-order receipts
  > PARTIAL: Implemented & verified with `notification.test.ts`; awaiting Compose verification.
- [ ] **SIM-SMS-02** [P1] Switches: down, slow, drop %, rate limit, receipt delay, receipt storm
  > PARTIAL: Switch controls exposed at `/__sim/switches`; awaiting Compose verification.
- [ ] **SIM-SMS-03** [P1] Message log API (count by client ref → detects duplicates) used by invariant checks
  > PARTIAL: Implemented at `/__sim/log` and exercised in `notification.test.ts`.

### 26c. `parikshahub_sim_whatsapp_svc`
- [ ] **SIM-WA-01** [P1] Higher throughput, reliable, **receipts late (minutes), out of order**; opt-in lookup; cost counter
  > PARTIAL: Implemented & verified (`notification.test.ts`); awaiting Compose verification.
- [ ] **SIM-WA-02** [P1] Switches and message log like SMS
  > PARTIAL: Implemented at `/__sim/*`; awaiting Compose verification.

### 26d. Email sink
- [ ] **SIM-MAIL-01** [P1] Mailpit wired as SMTP sink + API reads for assertions; throughput stats

### 26e. `parikshahub_sim_hub_svc` (scanning hub)
- [ ] **SIM-HUB-01** [P0] Generates **synthetic answer-sheet images** (150 questions) from a seed with **known ground-truth answers** (independent oracle for expected raw scores)
  > PARTIAL: Seeded generator & ground-truth map implemented; awaiting Compose verification.
- [ ] **SIM-HUB-02** [P0] Uploads via the real resumable protocol; 30 virtual hubs in parallel
  > PARTIAL: Resumable `HEAD`/`PATCH` protocol tested in `scanning.test.ts`; parallel 30-hub runner pending `TST-04`.
- [ ] **SIM-HUB-03** [P0] Switches: **break at X%**, resume, **duplicate whole batch**, slow network, flaky network
  > PARTIAL: Switches defined; network delay switch pending Compose integration.
- [ ] **SIM-HUB-04** [P1] Switches: unreadable-sheet percentage (low-contrast/blurred/multi-mark), **corrupt image**, conflicting re-scan of same serial
- [ ] **SIM-HUB-05** [P1] Sheet generation at scale (2 lakh/night rate) without exhausting memory (streaming)
- [ ] **SIM-HUB-06** [P1] Expected-results API for the scenario runner (ground truth per sheet)

### 26f. `parikshahub_sim_department_svc`
- [ ] **SIM-DEP-01** [P1] Receives webhooks, **verifies signatures with the published JWKS** (reference implementation of the documented verification), records deliveries, checks seq gaps
  > PARTIAL: Implemented & verified against `department_svc` (`department.test.ts`); awaiting Compose verification.
- [ ] **SIM-DEP-02** [P1] Switches: down for duration, slow, 5xx, timeouts, returns bad ack
  > PARTIAL: `down`, `return5xx`, `returnBadAck` switches implemented; awaiting Compose verification.
- [ ] **SIM-DEP-03** [P1] Received-log API; ~40 virtual departments
  > PARTIAL: `/__sim/log` implemented; awaiting Compose verification.

### 26g. `parikshahub_sim_centre_svc`
- [ ] **SIM-CTR-01** [P2] Generates attendance sync files per centre; offline for hours, out-of-order, duplicates, late corrections
- [ ] **SIM-CTR-02** [P2] Deterministic from seed; ground-truth attendance API

---
## 27. `parikshahub_ui` — React + Vite (plain but working; the core is judged, not the screens) (UI)

- [ ] **UI-01** [P0] Vite + React + TS app, React Router, TanStack Query, Tailwind, typed API client generated from `@parikshahub/contracts`
  > PARTIAL: Implemented `apps/parikshahub_ui` with Vite, React 19, React Router, TanStack Query, Tailwind CSS v4, and typed `@parikshahub/contracts` client (`vite build` + Vitest SSR test pass; live browser integration pending).
- [ ] **UI-02** [P0] Auth: candidate OTP login, staff login, token refresh, role-based route guards, role-aware navigation
  > PARTIAL: Implemented `AuthProvider`, refresh retry on 401, OTP + staff forms, and `RequireRole` route guards; live Compose login pending.
- [ ] **UI-03** [P0] Login page lists **demo credentials per role** in the demo deployment
  > PARTIAL: All 12 demo role credentials rendered & one-click fillable (`ui.test.tsx` verified); live login pending.
- [ ] **UI-04** [P0] Candidate portal: profile + preferences + accessibility, photo upload, application status timeline
  > PARTIAL: Profile/preferences/accessibility form, S3 presign/commit photo upload, and application timeline implemented; live backend check pending.
- [ ] **UI-05** [P0] Candidate: pay fee (simulated gateway page), payment status that survives timeouts/late callbacks
  > PARTIAL: Fee initiation with `Idempotency-Key` and polling reconciliation status implemented; live Compose test pending.
- [ ] **UI-06** [P1] Candidate: seat/centre/shift, admit-card page with **state + position + ETA** while generation runs, download when ready, photo-change action, "this card is invalid, new one issued" banner
- [ ] **UI-07** [P1] Candidate: provisional/final answer key view, file objections (pay ₹100 per question), objection status and refund state
- [ ] **UI-08** [P1] Candidate: result page (own result only), **revision history**, **"why did my marks change"** explanation (question deltas, shift stats before/after, rank change), notifications inbox
- [ ] **UI-09** [P1] Public pages: result lookup (roll no + DOB), "results at HH:MM" countdown driven by server time, QR verify page
  > PARTIAL: Public result lookup, server-clock display, and `/verify` + `/v/:token` QR pages implemented; live integration pending.
- [ ] **UI-10** [P1] Controller console: run allocation, stats, fairness, unmet needs, run diff, centre list, **cancel centre**, overflow worklist
  > PARTIAL: Controller allocation dry-run / live trigger card built in `StaffConsolePage.tsx`; detailed overflow/centre-cancel UI pending.
- [ ] **UI-11** [P1] Finance console: payments search, mismatches, force re-query, refunds, daily totals, CSV export
  > PARTIAL: Finance stale-attempt reconciliation trigger built in `StaffConsolePage.tsx`; mismatch table & CSV export pending.
- [ ] **UI-12** [P1] Scanning-ops console: batches per hub, progress, missing items, quarantine list, shift completeness
- [ ] **UI-13** [P1] **Reviewer workbench**: image viewer, machine guess, correct answers, claim/lease timer, next task
- [ ] **UI-14** [P1] Subject-expert console: key editor, four-eyes approval, grouped objections, decisions, diff preview
- [ ] **UI-15** [P1] Chairman console: readiness gates (green/red with evidence), schedule publication minute, approve revision, revision list
  > PARTIAL: Audit/revision verification trigger added in `StaffConsolePage.tsx`; gate matrix UI pending.
- [ ] **UI-16** [P1] Department portal: selected list, revision diffs, delivery/ack status, **verification helper** (paste a webhook, check signature)
  > PARTIAL: Webhook payload SHA-256 verification helper & department catch-up client added in `StaffConsolePage.tsx`; full delivery table pending.
- [ ] **UI-17** [P1] Helpdesk 360: look up a candidate → admit-card status, payment, notifications, mark-change explanation (masked PII)
- [ ] **UI-18** [P1] Sysops console: **virtual clock control**, queue depths, DLQ viewer/replay, component health, **kill/restart buttons**, simulator switches, invariant monitor, notification campaign dashboard
  > PARTIAL: VirtualClock advance/freeze/resume & Audit hash-chain verifier built in `StaffConsolePage.tsx`; queue depth/DLQ UI pending.
- [ ] **UI-19** [P2] Trace explorer: paste a correlation id → causal timeline across services
- [ ] **UI-20** [P2] Error boundaries, skeleton/empty states, a11y basics (labels, keyboard, contrast), i18n scaffolding (English + one regional language)
  > PARTIAL: Added React `ErrorBoundary`, accessible ARIA labels & status regions in `parikshahub_ui`; i18n locale switch pending.
- [ ] **UI-21** [P2] Playwright smoke test: apply → pay → view admit card → result lookup
- [ ] **UI-22** [P1] Built as static assets served by the edge container (no Node at runtime)
  > PARTIAL: Multi-stage Nginx static Dockerfile + SPA `nginx.conf` implemented and Vite bundle built (`dist/`); container image build pending Docker daemon.

---

## 28. CROSS-CUTTING CONCERNS (XC)

### Event versioning (scenario 17)
- [ ] **XC-01** [P2] Compatibility rules documented: additive = same version; breaking = new `vN`; consumers ignore unknown fields
- [ ] **XC-02** [P2] Pick one event whose shape changes (e.g. `allocation.seat.assigned` v1 `seat: string` → v2 `seat: {centre, shift, no, class}`); producer dual-publishes during migration
  > PARTIAL: `AllocationSeatAssignedV1` + `AllocationSeatAssignedV2` schemas implemented in `@parikshahub/contracts`; producer dual-publish toggle pending.
- [ ] **XC-03** [P2] Upcasters let a v2 consumer read v1 and a v1 consumer keep working; both run **side by side**; nothing breaks (SC-17)
  > PARTIAL: Implemented `@parikshahub/upcasters` (`UpcasterRegistry`) & verified `SC-17` in unit & scenario runner; live multi-replica Compose test pending.
- [ ] **XC-04** [P2] Contract tests fail the build if a published version's schema changes

### Reliability
- [ ] **XC-05** [P0] Outbox/inbox used by **every** service; lint rule/test that no handler publishes outside the outbox
- [ ] **XC-06** [P0] Retry topology: backoff retry queues → DLQ with reason headers; replay tooling
- [ ] **XC-07** [P1] Back-pressure end to end: consumer prefetch, publisher confirms, queue length limits, circuit breakers, bounded concurrency
- [ ] **XC-08** [P1] Ordering strategy per aggregate (`aggregateVersion`); out-of-order future events parked and retried; stale events ignored
- [ ] **XC-09** [P1] Graceful shutdown and resume everywhere (SIGTERM drains in-flight, leases released)
- [ ] **XC-10** [P1] Startup tolerance: services wait/retry for broker and DB instead of crashing
- [ ] **XC-11** [P2] "State and event never disagree": test that crashes the process between commit and publish and shows the event still goes out (outbox relay)

### Observability
- [ ] **XC-12** [P1] One `correlationId` per user action propagated through HTTP, AMQP headers, job messages, logs, spans, DB rows (`correlation_id` columns on key tables)
- [ ] **XC-13** [P1] Metrics: request rate/latency, queue depth per queue, consumer lag, outbox lag, DLQ size, worker throughput, projection lag, invariant violations
- [ ] **XC-14** [P1] Grafana dashboards: platform overview, queues, admit-card run, result day, notification campaign
- [ ] **XC-15** [P1] Alert rules: DLQ > 0, outbox lag, projection lag, scheduler missed fire, invariant violation, payment mismatch
- [ ] **XC-16** [P2] Test that one correlation id from a gateway call can be followed to every downstream event and job (SC trace test)

### Security & privacy
- [ ] **XC-17** [P1] Deny-by-default authZ everywhere; ownership checks on every candidate resource (INV-10 test suite with horizontal-access attempts)
  > PARTIAL: Gateway deny-by-default `ROUTE_POLICIES` & Supertest horizontal IDOR suite (`invariants_and_security.test.ts`) verified; full multi-service Compose sweep pending.
- [ ] **XC-18** [P1] Input validation on every boundary (Zod); body-size and rate limits; no stack traces to clients
- [ ] **XC-19** [P1] Short-TTL presigned URLs; buckets private; no public object listing
- [ ] **XC-20** [P1] No PII in logs, traces, metrics labels, or error messages (test with a log-scraper)
  > PARTIAL: PII log-scraper unit test verifies `@parikshahub/telemetry` Pino redaction (`invariants_and_security.test.ts`); container log verification pending Compose.
- [ ] **XC-21** [P1] Synthetic data only; secrets only via env; `.env.example` complete
- [ ] **XC-22** [P2] Security headers/CSP at the edge; dependency audit clean or documented; CORS locked to the UI origin
- [ ] **XC-23** [P2] Result-lookup abuse protection (enumeration resistance, per-IP + per-roll rate limits)

### Data & migrations
- [ ] **XC-24** [P1] Expand/contract migration discipline; every migration reversible or documented
- [ ] **XC-25** [P1] Indexes reviewed against real query plans for the big tables (sheets, scores, seats, assignments, ledger)
- [ ] **XC-26** [P2] Partition strategy implemented for `scores`, `event_log`, `outbox`; outbox/inbox retention jobs

---

## 29. TESTING (TST) — everything runs in containers

- [ ] **TST-01** [P0] Vitest in every package/service; `docker compose run --rm tools test` runs the whole suite
- [ ] **TST-02** [P0] Integration tests against real Postgres/Redis/RabbitMQ/MinIO from compose (not mocks)
- [ ] **TST-03** [P1] Contract tests: REST DTOs and event payloads vs `@parikshahub/contracts`; consumer-driven checks per consumer
  > PARTIAL: DTO & 42-event schema contract tests verified (`contracts.test.ts` + `invariants_and_security.test.ts`); Compose verification pending.
- [ ] **TST-04** [P0] **Scenario runner** `tools/parikshahub_scenarios`: `docker compose run --rm scenarios run <id|all> --seed <n> [--scale small|medium|large] [--target <url>]`
  > PARTIAL: Implemented CLI & in-process runner + `--target` HTTP smoke check (`node tools/parikshahub_scenarios/dist/cli.js run all --seed 42 --scale small`); Compose `scenarios` service wiring pending.
- [ ] **TST-05** [P0] Runner phases: arrange (isolated exam cycle + seed) → act (drive APIs, inject faults, kill containers) → wait (convergence with timeouts, virtual clock) → assert (scenario checks **plus all INV-1…10**) → report (human + JSON, non-zero exit on failure)
  > PARTIAL: Arrange/act/wait/assert/report phases + human/JSON reporting verified in Vitest & CLI; full container-kill & distributed Compose INV-09 check pending.
- [ ] **TST-06** [P0] **Repeatable from a seed**: same seed ⇒ same data, same fault schedule, same verdict; seed printed on every run
  > PARTIAL: Seeded Mulberry32 PRNG determinism verified across repeated CLI/Vitest runs; Compose end-to-end verification pending.
- [ ] **TST-07** [P1] Runner can target the **live public deployment** on demand (read-only safe checks + isolated cycle)
- [ ] **TST-08** [P1] Runner extensibility: declarative scenario definitions so reviewers' own scenarios can be added without code changes to the runner core
- [ ] **TST-09** [P1] Invariant checker library: each INV is checked both through the service's `/internal/invariants` and through black-box public/department APIs
  > PARTIAL: `/internal/invariants` endpoints implemented & tested across services (`invariants_and_security.test.ts`); Compose black-box runner integration pending.
- [ ] **TST-10** [P1] **Property-based / model-based tests** (fast-check) with shrinking and seed replay: INV-1 (payments), INV-2/INV-3 (allocation + cancellation), INV-4 (scanning + scoring), INV-9 (notifications), read-model rebuild equivalence
  > PARTIAL: `fast-check` property suites pass across INV-1, INV-2/3, INV-4, INV-9, normalisation, and read-model rebuild (`property_invariants.test.ts`, `allocation.test.ts`, `merit.test.ts`); Compose `tools test` execution pending.
- [ ] **TST-11** [P1] Chaos tests: for each component, kill during load → expected behaviour table verified (see XC and ops doc)
- [ ] **TST-12** [P1] CI pipeline runs lint, typecheck, unit, integration and a fast scenario subset on every push
  > PARTIAL: Added `.github/workflows/ci.yml` running build, lint, typecheck, Vitest, scenarios, and Compose config check; GitHub remote run pending push.
- [ ] **TST-13** [P2] Flake control: tests never use sleeps — only `eventually()` with virtual clock

### 29a. Scenario acceptance (each: implemented · automated test · runnable via runner · runnable against live)

- [ ] **SC-01** [P0] **Payment**: gateway times out → client retries safely → success callback arrives twice, one an hour late (virtual clock) → exactly one settlement, one ledger credit, no second charge at the gateway sim
  > PARTIAL: Verified in `payments.test.ts` & scenario runner (`--seed 42`); Compose stack execution pending.
- [ ] **SC-02** [P0] **Allocation of 9 lakh**: no centre-shift over capacity, every accessibility need met, run twice → identical `output_fingerprint`
  > PARTIAL: 9L benchmark verified in `allocation.test.ts` & scaled run in scenario runner; Compose stack execution pending.
- [ ] **SC-03** [P1] **Centre cancels (900 candidates)**: only those 900 move, everyone else's seat unchanged, old cards invalid everywhere including QR, new cards issued, each of the 900 notified **once**
  > PARTIAL: Minimal relocation & QR invalidation verified in unit & scenario runner; notification service & Compose execution pending.
- [ ] **SC-04** [P0] **Admit cards for 9 lakh**: worker killed mid-run → run completes, no gaps, no duplicates
  > PARTIAL: Mid-run worker crash & lease recovery verified in `admitcard.test.ts` & scenario runner; real container-kill under Compose pending.
- [ ] **SC-05** [P1] **Photo update**: only that candidate's card regenerated, jumps the bulk queue (urgent lane), old version invalid
  > PARTIAL: Single-card reissue & immediate `SUPERSEDED` QR invalidation verified in scenario runner (`SC-05`); RabbitMQ urgent lane queue pending Compose.
- [ ] **SC-06** [P1] **Thousands download while generating**: each sees their own state/position/ETA; no errors; no on-demand rendering; latency stays flat
  > PARTIAL: Verified pre-rendered-only lookup during active bulk run in scenario runner (`SC-06`); high-concurrency HTTP soak pending Compose/k6.
- [ ] **SC-07** [P0] **Hub upload**: broken at 40% then resumed; another hub uploads the same batch twice → no loss, no duplicates
  > PARTIAL: Verified in `scanning.test.ts` & scenario runner; Compose stack execution pending.
- [ ] **SC-08** [P1] **3,000 unreadable sheets**: review queue; machine-read sheets keep scoring; normalisation/publication wait (D-09) and the test proves exactly when
  > PARTIAL: Verified in scenario runner (`SC-08`: readable scored immediately while `D-09` blocks normalisation with review pending); 3k scale Compose run pending.
- [ ] **SC-09** [P1] **12,000 objections paid**: upheld refunded once, rejected none, totals reconcile in the ledger
  > PARTIAL: Paid objection dedupe & exact `upheld`/`rejected` refund emission verified in `SC-09`; 12k ledger settlement benchmark pending Compose.
- [ ] **SC-10** [P0] **Revised key (3 answers changed, 1 dropped)**: every affected sheet rescored, normalisation recomputed, each candidate can see why their marks changed
  > PARTIAL: Verified in `scoring.test.ts` & scenario runner; Compose stack execution pending.
- [ ] **SC-11** [P1] **Rescoring crash**: scoring worker killed halfway through 3 lakh sheets → finishes, no duplicates/gaps
  > PARTIAL: Lease-expiry recovery mid-rescore chunk verified in `scoring.test.ts` & scenario runner (`SC-11`); live 3L container-kill pending Compose.
- [ ] **SC-12** [P1] **Result minute**: nothing visible before T, all visible at T for everyone, lookups healthy at peak with scoring/merit/results services stopped
  > PARTIAL: Embargo flip at `T-1s` vs `T` & query isolation verified in `query.test.ts` & scenario runner; Compose container-stop check pending.
- [ ] **SC-13** [P1] **9 lakh notifications via a 100/s vendor dropping 2%**: unreached found and reached by another channel, **zero duplicates per channel**, coverage = 100%
  > PARTIAL: Scaled waterfall + 2% silent drop + crash `UNKNOWN` recovery verified in `notification.test.ts` with 100% coverage & zero per-channel duplicates; full 9L benchmark pending.
- [ ] **SC-14** [P2] **Post-publication normalisation error**: corrected revision r2, ranks change, all affected departments notified including one down for a day, candidates see the reason
  > PARTIAL: Revision r2 delivery + Ed25519 signature + 24h downtime catch-up verified in `department.test.ts` & scenario runner (`SC-14`); Compose integration pending.
- [ ] **SC-15** [P2] **Late/out-of-order attendance**: converges to the right state; sheet for an absent candidate flagged, not scored; late correction releases it
  > PARTIAL: Convergent folding & late PRESENT sheet release verified in `attendance.test.ts`; Compose integration pending.
- [ ] **SC-16** [P1] **Corrupt image**: quarantined, nothing behind it blocked, someone is told
  > PARTIAL: Corrupt OMR quarantine & unblocked queue verified in `scanning.test.ts` & scenario runner; staff notification & Compose check pending.
- [ ] **SC-17** [P2] **Event shape change**: old and new versions side by side, nothing breaks
  > PARTIAL: Verified `allocation.seat.assigned.v1 -> v2` via `UpcasterRegistry` in `@parikshahub/upcasters` & scenario runner (`SC-17`); dual-consumer Compose check pending.
- [ ] **SC-18** [P2] **Merit list deleted**: rebuilt from history, content hash identical to the published list
  > PARTIAL: Replay from `AuditService` matching SHA-256 ranklist hash verified in scenario runner (`SC-18`); live Compose DB-wipe check pending.

### 29b. Invariant tests (each has a SQL/API checker + at least one adversarial test)

- [ ] **INV-01** [P0] No applicant charged the fee more than once; upheld objection refunded exactly once
- [ ] **INV-02** [P0] No centre-shift over seats, ever (also under concurrent runs, cancellations, retries)
- [ ] **INV-03** [P0] Exactly one seat per candidate; rerun identical
- [ ] **INV-04** [P0] No sheet lost, none scored twice, however many uploads/redeliveries
- [ ] **INV-05** [P0] Every mark traces to sheet image + KeySet version + normalisation version
- [ ] **INV-06** [P1] Publish only when every sheet is scored against the final key; nobody sees any result before the minute
- [ ] **INV-07** [P1] Published results never change silently; every correction is a numbered revision with reason, visible to candidates and departments
- [ ] **INV-08** [P1] Replaced/withdrawn card or selection shows invalid everywhere, including the QR
- [ ] **INV-09** [P1] Every candidate notified on ≥1 channel; never twice on the same channel
- [ ] **INV-10** [P1] No one sees another candidate's personal details, photo, or sheet (horizontal-access test suite across all candidate-facing endpoints)

---

## 30. LOAD TESTS (LOAD) — `tools/parikshahub_loadtest`

- [ ] **LOAD-01** [P1] k6 script: result-lookup ramp (scaled-down) with realistic roll-no/DOB distribution
  > PARTIAL: `tools/parikshahub_loadtest/result-lookup.js` created; execution pending live k6 + deployed stack.
- [ ] **LOAD-02** [P1] Run with **scoring/merit/results/notification services stopped**; confirm lookups unaffected
- [ ] **LOAD-03** [P1] Record: hardware, replicas, RPS, p50/p95/p99, error rate, **the point where it starts to struggle and why** (CPU, Redis, event loop, connection limits)
- [ ] **LOAD-04** [P1] Scale `query_svc` replicas 1→2→4 and record the effect
- [ ] **LOAD-05** [P1] Admit-card download burst test while a bulk run is in progress
- [ ] **LOAD-06** [P1] Extrapolation to 20 lakh/h and the 9 lakh/48 h admit-card window in `docs/operations.md` (clearly labelled as extrapolation)
- [ ] **LOAD-07** [P2] Notification throughput test: measured sends/s per channel vs the 500/s target
- [ ] **LOAD-08** [P2] Result-minute spike test (all clients hit at T)

---

## 31. DEPLOYMENT & OPERATIONS (OPS)

- [ ] **OPS-01** [P1] Provision one VM (≥ 8 GB RAM recommended), install Docker, firewall (80/443 only), non-root deploy user
- [ ] **OPS-02** [P1] Domain + automatic TLS via Caddy
- [ ] **OPS-03** [P1] Production compose override: restart policies, resource limits, no dev ports exposed, strong generated secrets via env file (not committed)
- [ ] **OPS-04** [P1] **Deploy early (Wave 2)**; demo data seeded; **one login per role** verified in a private browser window
- [ ] **OPS-05** [P1] Post-deploy smoke script (health of all services, one full candidate journey)
- [ ] **OPS-06** [P1] CI/CD: build images, push, SSH deploy via compose; rollback = previous image tags
- [ ] **OPS-07** [P1] Backups: `pg_dump` cron per service DB, MinIO bucket sync, restore tested once
- [ ] **OPS-08** [P1] Log rotation, disk-space alert (sheet images are large: ~100 GB per night at full scale)
- [ ] **OPS-09** [P1] Demo reset button/command that restores a clean state safely
- [ ] **OPS-10** [P2] Uptime check + alert routing for the public URL
- [ ] **OPS-11** [P1] **Operations document** `docs/operations.md`: deployed topology; what scales; **what breaks first**; how queues drain (with numbers); how marks and money stay correct; monitoring and alerts; rough monthly cost (deployed and a real-scale estimate)
  > PARTIAL: Created `docs/operations.md` with topology, bottleneck analysis, drain math, runbooks, and extrapolated costs; live hardware numbers pending deployment.
- [ ] **OPS-12** [P1] Admit-card release plan with measured numbers (render rate/s per worker, workers needed for the window, object-store and CDN notes)
  > PARTIAL: Documented in `docs/operations.md` §2.2; measured multi-worker Compose timings pending.
- [ ] **OPS-13** [P1] Result-day plan with measured numbers (lookup capacity per replica, pre-warm timing, CDN/edge strategy, Redis sizing, SMS/WhatsApp/email plan with the 100/s arithmetic)
  > PARTIAL: Documented in `docs/operations.md` §2.1 & §2.3; measured peak k6 numbers pending.
- [ ] **OPS-14** [P1] Runbooks: worker stuck, DLQ growth, projection lag, scheduler missed fire, department endpoint down, payment mismatch, key revision pipeline stuck
  > PARTIAL: Documented in `docs/operations.md` §4.
- [ ] **OPS-15** [P3] Real-scale cost model (managed Postgres, broker cluster, object storage/egress, CDN, SMS/WhatsApp costs)

---

## 32. DOCUMENTATION DELIVERABLES (DOC)

- [ ] **DOC-01** [P0] `README.md`: one-command setup from a fresh clone; how to run tests, scenario runner, load test; **how to scale a worker**; demo logins; live URL; video link; index of docs
  > PARTIAL: Updated `README.md` with setup, test/scenario commands, worker scaling, all 12 demo logins, and docs index; live URL & video link pending deployment.
- [ ] **DOC-02** [P0] `docs/solution.md`: derived requirements; conflicts and open questions with decisions (section 4 above, expanded); architecture diagram (Mermaid); service and worker boundaries with reasons; decision records; **table of which scenarios pass and which do not**; known bugs and limitations; **where AI was used and how its output was checked**
  > PARTIAL: Completed architecture diagram, invariants/scenario matrices, sequence diagrams, ownership table, honest limitations, and 18/18 scenario runner status; Compose runtime test table pending Docker daemon.
- [x] **DOC-03** [P1] Sequence diagrams for key flows (payment, allocation + cancel, admit-card run, sheet → score → rescore, publish, notification waterfall, department delivery)
- [ ] **DOC-04** [P0] `docs/openapi.yaml`: every public and department endpoint, generated from Zod contracts, linted (Spectral), examples included
  > PARTIAL: Generated `docs/openapi.yaml` from `@parikshahub/contracts` via `tools/generate-openapi.mjs` with schemas and examples; Spectral CLI linting pending.
- [x] **DOC-05** [P0] `docs/events.md`: catalogue of **every event and queue** — message shape, version, producer, consumers, retry rule, DLQ — including **how a department verifies a notification**
- [ ] **DOC-06** [P1] `docs/operations.md` (see OPS-11)
  > PARTIAL: Created `docs/operations.md`; live hardware measurement capture pending deployment.
- [x] **DOC-07** [P1] ER diagrams per service; data-ownership table
- [x] **DOC-08** [P1] ADR index; assumptions log; threat model; invariant → mechanism table
- [x] **DOC-09** [P1] `docs/ai-usage.md`: honest log of AI use and verification
- [x] **DOC-10** [P1] Honest "not done / known bugs" list that matches the unticked items on this board

### Walkthrough video (≤ 3 minutes, not a tour of screens)
- [ ] **VID-01** [P1] 0:00–0:45 architecture: services, broker, queues, outbox, read models, ledger
- [ ] **VID-02** [P1] 0:45–1:45 one candidate from application to published result, shown through events and queues (Jaeger/trace or runner output + RabbitMQ UI)
- [ ] **VID-03** [P1] 1:45–2:45 **scenario 4 or 11 live with a worker killed** and the invariants shown holding
- [ ] **VID-04** [P1] Upload with view access (Drive/Loom); open it in a private window; link in README and form

---

## 33. LIVE-DEFENCE READINESS (INT)

- [x] **INT-01** [P1] One-page cheat sheet per service: what it owns, events in/out, failure behaviour, the invariants it protects
- [ ] **INT-02** [P1] Be able to explain and **modify live**: outbox relay, inbox dedupe, allocation core, payment state machine, rescore chunking, normalisation maths, notification state machine, embargo/release pointer
- [x] **INT-03** [P1] Prepare answers to "why is X here?" for every added dependency/service (Redis ×2, Mailpit, MinIO, Jaeger, Caddy, ops sidecar)
- [ ] **INT-04** [P1] Prepare the honest story on what was cut and why (the build-order reasoning)
- [ ] **INT-05** [P2] Practise two live changes: add a field to an event with versioning; change the tie-break rule and rerun the merit rebuild

---

## 34. FINAL SUBMISSION CHECKLIST (SUB)

- [ ] **SUB-01** [P0] Repo is **public**; no secrets, no real personal data; `git log` is meaningful
- [ ] **SUB-02** [P0] **Fresh-clone dry run on a clean machine with only Docker**: one command brings up everything incl. demo data; tests, scenario runner, and load test all run the documented way
- [ ] **SUB-03** [P0] Kill/restart each component individually while others cope (documented evidence)
- [ ] **SUB-04** [P0] Minimum bar verified: ≥3 services + 2 worker kinds talking via events/queues; scenarios 1, 2, 4, 7, 10 pass through the runner
- [ ] **SUB-05** [P1] Strong bar verified: scenarios 3, 5, 9, 11, 12, 13, 16; random-sequence tests for INV-2/3/4; read model survives scoring outage; public URL live; real numbers in operations doc
- [ ] **SUB-06** [P2] Outstanding bar attempted: 14, 15, 17, 18, tracing end to end
- [ ] **SUB-07** [P0] README links: live URL, video, docs index, demo logins
- [ ] **SUB-08** [P0] Open the **repo, live URL, and video in a private browser window**
- [ ] **SUB-09** [P0] Scenario table in `docs/solution.md` matches reality (generated from the last runner report)
- [ ] **SUB-10** [P0] Board audited: every `[x]` is genuinely done; every gap is in the known-limitations list
- [ ] **SUB-11** [P0] Submit form: repo link, live URL, video link, **resume uploaded**
- [ ] **SUB-12** [P0] **No pushes after the deadline (Sun 6 Dec 2026, 23:59 IST)**; submit with buffer

---

## 35. PROGRESS DASHBOARD (agent: paste the output of `tools/board_progress` here before each commit)

| Section | Done | Total | % |
|---|---|---|---|
| 5. REQUIREMENTS & ANALYSIS (REQ) — `docs/requirements.md`, `docs/adr/` | 11 | 13 | 84.6% |
| 6. REPOSITORY & DEVELOPER EXPERIENCE (REPO) | 10 | 13 | 76.9% |
| 7. SHARED PACKAGES (PKG) — `packages/@parikshahub/*` | 23 | 23 | 100.0% |
| 8. INFRASTRUCTURE & ONE-COMMAND ENVIRONMENT (INF) — `infra/`, `docker-compose.yml` | 0 | 23 | 0.0% |
| 9. `parikshahub_gateway_svc` — edge API (GW) | 0 | 17 | 0.0% |
| 10. `parikshahub_identity_svc` — users, roles, tokens (ID) | 0 | 15 | 0.0% |
| 11. `parikshahub_registration_svc` — applicants and applications (REG) | 0 | 15 | 0.0% |
| 12. `parikshahub_payments_svc` — fees, objection fees, refunds, ledger (PAY) | 0 | 23 | 0.0% |
| 13. `parikshahub_allocation_svc` — centres, seats, allocation (ALC) | 0 | 22 | 0.0% |
| 14. `parikshahub_admitcard_svc` — admit cards, runs, priority lanes (ADM) | 0 | 22 | 0.0% |
| 15. `parikshahub_scanning_svc` — hub uploads, OMR, review queue (SCN) | 0 | 23 | 0.0% |
| 16. `parikshahub_attendance_svc` — centre attendance, offline sync (ATT) | 0 | 10 | 0.0% |
| 17. `parikshahub_answerkey_svc` — key sets, objections (KEY) | 0 | 14 | 0.0% |
| 18. `parikshahub_scoring_svc` — scoring and rescoring (SCR) | 0 | 18 | 0.0% |
| 19. `parikshahub_merit_svc` — normalisation, ranking, selection (MRT) | 0 | 15 | 0.0% |
| 20. `parikshahub_results_svc` — publication, revisions, pipelines (RES) | 0 | 17 | 0.0% |
| 21. `parikshahub_notification_svc` — channels, rate limits, no duplicates (NTF) | 0 | 17 | 0.0% |
| 22. `parikshahub_department_svc` — signed notifications and catch-up (DEP) | 0 | 13 | 0.0% |
| 23. `parikshahub_query_svc` — read models: lookups, QR checks, admit-card status (QRY) | 0 | 17 | 0.0% |
| 24. `parikshahub_audit_svc` — history ledger and traces (AUD) | 0 | 8 | 0.0% |
| 25. `parikshahub_control_svc` — clock, exam config, seeding, fault control (CTL) | 0 | 13 | 0.0% |
| 26. SIMULATORS (SIM) — each with a control API (`/__sim/*`), seeded determinism, metrics, request log | 0 | 22 | 0.0% |
| 27. `parikshahub_ui` — React + Vite (plain but working; the core is judged, not the screens) (UI) | 0 | 22 | 0.0% |
| 28. CROSS-CUTTING CONCERNS (XC) | 0 | 26 | 0.0% |
| 29. TESTING (TST) — everything runs in containers | 0 | 41 | 0.0% |
| 30. LOAD TESTS (LOAD) — `tools/parikshahub_loadtest` | 0 | 8 | 0.0% |
| 31. DEPLOYMENT & OPERATIONS (OPS) | 0 | 15 | 0.0% |
| 32. DOCUMENTATION DELIVERABLES (DOC) | 6 | 14 | 42.9% |
| 33. LIVE-DEFENCE READINESS (INT) | 2 | 5 | 40.0% |
| 34. FINAL SUBMISSION CHECKLIST (SUB) | 0 | 12 | 0.0% |
| **TOTAL** | **52** | **516** | **10.1%** |
