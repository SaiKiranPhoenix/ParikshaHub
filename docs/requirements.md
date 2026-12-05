# ParikshaHub — Requirements, Conflicts, Open Questions & Numeric Budgets

> **Source Brief:** Algohire Technologies Full Stack Software Engineer Take-Home Assessment ("ParikshaHub" — Saptagiri State Recruitment Board).
> **System Rule:** A government exam result must be provably pure — never wrong, never early, never silently changed.

---

## 1. Numbered Requirements (`REQ-01`)

| ID | Source | Type | Tier | Requirement |
|---|---|---|---|---|
| R-001 | Brief §1 | Functional | P0 | Candidate registration with profile, 3 distinct ranked district preferences, ranked post preferences, accessibility needs (ground floor / scribe), and fee waiver claims. |
| R-002 | Brief §1 | Functional | P0 | Enforce application, correction, allocation-freeze, admit-card release, objection, and result-publication windows using an injected shared `Clock`. |
| R-003 | Brief §1 | Functional | P0 | Generate unique deterministic roll numbers with a check digit per exam cycle. |
| R-004 | Brief §1 | Functional | P0 | Candidate photo upload via presigned S3 PUT, validated for type/size/dimensions, content-hashed, versioned (`photoVersion`). |
| R-005 | Brief §2 / INV-1 | Invariant | P0 | Exam fee (₹500 = `50000` paise; ₹0 if waived) charged **at most once** per applicant; partial unique index blocks concurrent non-terminal attempts. |
| R-006 | Brief §2 / INV-1 | Invariant | P0 | Upheld answer-key objections (₹100 = `10000` paise per question line) are refunded **exactly once** per `objectionFeeLineId`. |
| R-007 | Brief §2 | Non-Functional | P0 | Handle payment gateway timeouts, duplicate callbacks, late callbacks, and callback vs status-query disagreement monotonically without double-settlement. |
| R-008 | Brief §2 / INV-2 | Invariant | P0 | No centre-shift is ever allocated more candidates than its seat capacity (`assignments.seat_id` UNIQUE + materialised `seats`). |
| R-009 | Brief §2 / INV-3 | Invariant | P0 | Each eligible candidate holds **exactly one** seat per exam cycle (`assignments.candidate_id` UNIQUE), and rerunning allocation on identical inputs produces the identical `output_fingerprint`. |
| R-010 | Brief §3 | Functional | P0 | Pure deterministic allocation core: Phase 1 places accessibility candidates on ground-floor/scribe slots; Phase 2 places remaining candidates by preference 1→2→3, balancing shifts round-robin per district. |
| R-011 | Brief §3 | Functional | P1 | Overflow allocation to nearest district with spare capacity, or explicit `UNALLOCATED` worklist if total demand exceeds total seats (never fabricate capacity). |
| R-012 | Brief §3 / SC-03 | Functional | P1 | Centre cancellation moves **only** candidates assigned to the cancelled centre-shifts using the same deterministic rule excluding the cancelled centre; untouched candidates retain exact seats. |
| R-013 | Brief §4 / SC-04 | Functional | P0 | Generate ~9 lakh PDF admit cards in-process (`pdfkit` + `qrcode` + Ed25519 signature) into S3/MinIO via chunked bulk worker queues with leases, heartbeats, and completeness verification. |
| R-014 | Brief §4 / SC-05 | Functional | P1 | Urgent priority lane (`render.urgent`) ensures single-candidate photo-update or relocation regenerations bypass bulk backlogs (`render.bulk`). |
| R-015 | Brief §4 / INV-8 | Invariant | P1 | Superseded or withdrawn admit cards immediately mark old versions invalid everywhere, including `/v/{token}` QR verification. |
| R-016 | Brief §4 / SC-06 | Non-Functional | P1 | Admit-card download endpoint never renders synchronously on request; returns short-TTL presigned URL when ready, or `{state, position, eta}` while queued/rendering. |
| R-017 | Brief §5 / SC-07 | Functional | P0 | 30 scanning hubs upload batches with manifest checksums using resumable per-file uploads (`HEAD` offset + `PATCH` / S3 multipart) and idempotent batch commits. |
| R-018 | Brief §5 / INV-4 | Invariant | P0 | No answer sheet is lost or scored twice across upload breaks, duplicate batches, or message redeliveries (`sheet_serial` unique; same hash = no-op; different hash = keep first + flag conflict). |
| R-019 | Brief §5 / SC-08 | Functional | P1 | Readable sheets score immediately; unreadable sheets route to leased human review tasks; corrupt images quarantine immediately without blocking behind-queue items (`SC-16`). |
| R-020 | Brief §6 / ATT | Functional | P1 | Append-only centre attendance events folded deterministically by `(eventTime, centreSeq)` (tie favours `PRESENT`); sheet for an `ABSENT` candidate is withheld until late `PRESENT` arrives (`P2`). |
| R-021 | Brief §6 / KEY | Functional | P0 | Immutable versioned `KeySet` covering all 3 shift papers atomically (`PROVISIONAL → REVISED → FINAL`); supports multi-correct and dropped questions. |
| R-022 | Brief §6 / SC-09 | Functional | P1 | Paid objections grouped by question for four-eyes expert review; upheld if claimed answer ∈ revised accepted set or dropped; exact-once refund triggered. |
| R-023 | Brief §6 / SCR | Functional | P0 | Pure integer quarter-mark scoring (`+4 / −1 / 0`, dropped = `+4` for all); every score stores provenance (`sheetSha256`, `keySetVersion`, `answersVersion`, `scoringVersion`). |
| R-024 | Brief §6 / SC-10 | Functional | P0 | Chunked deterministic rescoring when KeySet or reviewed answers update, with lease/heartbeat resumption across worker crashes (`SC-11`). |
| R-025 | Brief §7 / MRT | Functional | P0 | Normalisation policy as versioned data; exact integer sums `(n, Σx, Σx²)` + `decimal.js` `(raw − shiftMean) / shiftSD * overallSD + overallMean` rounded half-up to 2 dp; zero-SD guarded. |
| R-026 | Brief §7 / MRT | Functional | P1 | Deterministic ranking (`normalised desc → fewer wrong → earlier DOB → shared rank at exact tie; deterministic cutoff tie-break by roll no`) and post selection (serial dictatorship). |
| R-027 | Brief §7 / INV-6 | Invariant | P0 | Publication gate blocks staging/publishing until every sheet in every shift is terminal against the final KeySet, attendance is closed, and normalisation + merit list are built. |
| R-028 | Brief §7 / SC-12 | Invariant | P1 | Embargoed publication: staged hidden and pre-warmed; at minute `T`, atomic `release_pointer` flips; zero data readable before `T` (`Clock` + pointer check on all read paths). |
| R-029 | Brief §7 / INV-7 | Invariant | P1 | Published revisions are immutable (DB triggers block `UPDATE`/`DELETE`), hash-chained, and corrections emit numbered revisions with per-candidate "why did my marks change" diffs. |
| R-030 | Brief §7 / SC-12 | Non-Functional | P1 | Result lookups served solely by `parikshahub_query_svc` (Redis + read DB) with zero synchronous calls to scoring/merit/results; survives total outage of upstream write services. |
| R-031 | Brief §8 / INV-9 | Invariant | P1 | Channel waterfall (Email + WhatsApp + throttled SMS) achieves 100% candidate coverage (`>= 1` channel delivered) and **zero duplicates per channel** (`SENDING` persisted before vendor call). |
| R-032 | Brief §8 / DEP | Functional | P1 | Department notifications pushed with Ed25519 signature (`kid` + JWKS), per-department gap-free `seq`, plus pull catch-up API (`GET /dept/feed?after=seq`) for offline recovery (`SC-14`). |
| R-033 | Brief §9 / INV-10 | Invariant | P0 | Strict privacy isolation: candidates access only their own application, card, sheet, and result; public result lookup requires Roll No + DOB with constant-time identical not-found/wrong-DOB response. |
| R-034 | Brief §9 / AUD | Functional | P1 | Append-only hash-chained global event ledger (`parikshahub_audit_svc`) with NDJSON replay API enabling full merit and read-model rebuild (`SC-18`). |
| R-035 | Brief §10 / CTL | Non-Functional | P0 | Isolated DB + least-privilege PG role per service; transactional outbox + idempotent inbox everywhere; RabbitMQ topic exchange + quorum queues + TTL retry + DLQ. |
| R-036 | Brief §10 / OPS | Non-Functional | P0 | One-command `docker compose up --build` from clean clone on host with Docker only; `tools` container runs tests, deterministic seeded scenario runner, and k6 load tests. |

---

## 2. Conflict & Trade-off Register (`REQ-02`)

| # | Competing Requirements / Constraints | Root Tension | Architectural Resolution |
|---|---|---|---|
| C-01 | **Chairman "exact minute `T` for everyone" vs pre-warming caches** | Pre-warming Redis before `T` risks leaking results early; warming at `T` causes thundering-herd DB collapse under 20L/h surge. | Stage & pre-warm results into hidden versioned keys in `parikshahub_query_svc` *before* `T`. Gate all read endpoints on **both** an atomic `release_pointer` in `redis-state` and injected `Clock >= publishAt`. At `T`, flipping the single pointer exposes pre-warmed data across all replicas in `< 1 s`. |
| C-02 | **9 lakh notifications in 30 min vs SMS 100/s limit** | `900,000 / 1,800 s = 500 msg/s` required, while SMS vendor caps at `100 msg/s` (max `180,000` in 30 min). | **Channel waterfall** (`D-15`): primary blast via Email (high throughput, Mailpit sink in dev) + WhatsApp (for opted-in candidates, budget-capped) + SMS (distributed Redis token-bucket capped at 90–95/s with headroom). Explicitly documented as a physical arithmetic constraint of the brief. |
| C-03 | **WhatsApp reliable-but-costly-and-late-receipts vs SMS cheap-but-2%-silent-drops** | WhatsApp receipts arrive minutes late (risking false premature SMS fallback); SMS silently drops 2% (requiring fallback to guarantee coverage). | Per-channel ack deadlines (`D-15`, `D-16`): wait for WhatsApp receipt window before escalating; unreached sweeper detects `SENT` without `DELIVERED` past deadline and escalates to the *next* channel, never retrying the *same* channel after `SENDING` to prevent same-channel duplicates. |
| C-04 | **"Scoring doesn't wait" vs "Publish only when all scored"** | Waiting for 3,000 manual OMR reviews would stall scoring of 8.97 lakh readable sheets; publishing before reviews finish would bias shift mean/SD. | Decouple scoring from normalisation (`D-09`): machine-readable sheets score immediately as they arrive; **normalisation and publication gates** block until every sheet in every shift is terminal (`SCORED`, `ABSENT_WITHHELD`, or `QUARANTINE_RESOLVED`). |
| C-05 | **Allocation by application time vs late payment callbacks** | Payment gateway callbacks can arrive 1 hour after checkout; ordering by payment-callback time would penalize victims of gateway latency. | Order allocation by `(submittedSeq, applicantId)` assigned when the application is submitted (`D-03`). Fee settlement or waiver approval is an *eligibility gate* checked at allocation cut-off, not the priority timestamp. |
| C-06 | **"Fair preference allocation" vs accessibility priority** | Strictly FIFO placement could exhaust ground-floor/scribe slots with non-disabled applicants before accessibility candidates are reached. | Two-phase deterministic allocation (`D-04`): Phase 1 places verified accessibility candidates on ground-floor/scribe seats; Phase 2 places remaining candidates in `(submittedSeq, id)` order by preference 1→2→3. |
| C-07 | **"Exactly one seat per candidate" vs capacity possibly below demand** | If total eligible applicants exceed total seats in a district or statewide, a hard "everyone gets a seat" rule is mathematically impossible without overfilling centres. | Overflow pass across districts (`D-05`); if statewide capacity is exhausted, mark remaining candidates `UNALLOCATED` with explicit reason and surface on controller worklist rather than breaching centre capacity (`INV-2`). |
| C-08 | **Departments "know at once" vs department endpoint down for a day** | Synchronous push fails if a department server is offline; pure polling delays notifications for healthy departments. | Dual delivery (`D-17`): per-department ordered webhook stream with Ed25519 signatures + exponential multi-day backoff + circuit breaker isolation, backed by a gap-free `seq` catch-up API (`GET /dept/feed?after=seq`). |
| C-09 | **Refund exactly once vs gateway timeouts** | Gateway timeout during refund leaves ambiguous state; naive retry risks double-refunding public funds. | Persist `refunds` row uniquely keyed by `objectionFeeLineId` with deterministic client refund reference before calling gateway (`D-12`, `PAY-14/15`). On timeout, query gateway by reference instead of issuing a second refund call. |
| C-10 | **Normalisation needs all shifts vs fast results** | Normalisation cannot compute `overallMean` and `overallSD` until all 3 shifts finish scanning & review. | Maintain incremental exact integer aggregates `(n, Σx, Σx²)` per shift (`MRT-04`) so the final normalisation calculation runs in milliseconds once the last shift reaches 100% terminal status. |

---

## 3. Open Questions Register & Locked Defaults (`REQ-03`)

*(Each open question resolves to the locked default `D-01`..`D-23` in `COMPLETION_BOARD.md` §4 unless overridden by the organisers.)*

| ID | Open Question | Locked Default Decision | Board Ref |
|---|---|---|---|
| OQ-01 | How are candidates assigned across the 3 shifts? | Balanced round-robin per district within Phase 1/2 so shift populations stay comparable for normalisation. | D-04 |
| OQ-02 | What happens if a district's capacity is exhausted? | Overflow pass to nearest district with spare seats (`overflow` flag); if statewide capacity is exhausted, `UNALLOCATED` worklist. | D-05 |
| OQ-03 | How are scribes modelled in centre capacity? | Explicit `scribeSlots` adjacent to ground-floor seats per `(centre, shift)`. | D-07 |
| OQ-04 | How are multi-bubble marks on one OMR question handled? | Treated as blank (`0` marks), flagged on the OMR read confidence vector; configurable per exam config. | D-08 |
| OQ-05 | Is SD population (`N`) or sample (`N-1`)? | Population SD (`÷ N`) over present and scored candidates; pooled `overallMean` and `overallSD` across all shifts; policy stored as versioned data. | D-10 |
| OQ-06 | How are post preferences and vacancies resolved? | Candidates submit ranked post preferences; deterministic serial dictatorship by merit rank against post vacancies (category rules configurable in P2). | D-22 |
| OQ-07 | When is an objection fee refunded ("upheld")? | Upheld if the objector's claimed answer is in the revised accepted answer set OR the question is dropped. | D-12 |
| OQ-08 | What triggers admit-card invalidation & reissue? | Photo update (urgent lane) or seat/centre change (reallocation/cancellation) immediately marks old card `SUPERSEDED` and enqueues urgent regeneration. | ADM-11/12 |
| OQ-09 | Is candidate photo visible on public QR verification? | No. QR verify returns validity status + masked minimal identity (`rollNo`, masked name, centre/shift); never photo or DOB. | D-20 |
| OQ-10 | What authenticates public result lookup? | Roll number + Date of Birth (`D-20`), constant-time hashed compare, identical response for not-found and wrong-DOB. | D-20 |
| OQ-11 | How are exact ties at the very post cutoff broken? | Exact ties after all 3 tie-breakers share a rank; at the final cutoff slot resolve deterministically by roll number and flag for controller audit. | D-23 |
| OQ-12 | How are fee waivers verified? | Waiver claim + supporting document uploaded during registration; staff review emits `registration.waiver.decided.v1`. | REG-08 |

---

## 4. Top 8 Questions for Organisers (`REQ-04`)

> **Status:** Ready to send to `prasanth.k@algohire.ai` and `shashi@algohire.ai` before Sat 5 Dec 2026, 20:00 IST.

**Subject:** Clarification Questions — ParikshaHub (Saptagiri State Recruitment Board)

1. **Notifications vs SMS 100/s Cap:** Sending 9 lakh alerts in 30 minutes requires ~500/s, whereas the SMS gateway caps at 100/s (~1.8 lakh in 30 min). Is a multi-channel waterfall (Email + opted-in WhatsApp + throttled SMS) acceptable as the primary solution, with SMS reserved for candidates lacking email/WhatsApp or unreached after ack deadline?
2. **Scoring vs Review Queue vs Publication:** Should machine-readable OMR sheets be scored immediately while the ~3,000 unreadable sheets sit in review, blocking *normalisation and publication* (rather than initial scoring) until all shifts are 100% terminal?
3. **Capacity Shortage / Overflow:** If a district's centres fill up (or total capacity is below eligible applicants), should candidates overflow to the nearest district with spare seats and otherwise enter an explicit `UNALLOCATED` controller worklist rather than exceeding centre capacity?
4. **Objection Refund Rule ("Upheld"):** Should an objection be treated as upheld (triggering the ₹100 refund) whenever the candidate's claimed answer is in the revised accepted set *or* the question is dropped?
5. **Multi-Bubble OMR Answers:** When a candidate darkens multiple bubbles for a single-choice question, should it score as `0` (blank) rather than `-0.25` (wrong)?
6. **Normalisation SD & Pooling:** Should normalisation use population standard deviation (`÷ N`) over present scored candidates with pooled overall mean/SD across all 3 shifts?
7. **Allocation Ordering vs Late Payment Callbacks:** Should allocation priority order use the server's application submission sequence (`submittedSeq`) with fee settlement acting as an eligibility gate before allocation cut-off, so delayed payment callbacks do not penalise applicants?
8. **Public QR Verification Privacy:** Should the public QR verification endpoint on admit cards return only validity status + masked candidate details + centre/shift (omitting photo and DOB to protect privacy)?

---

## 5. Numeric Budgets & Sizing (`REQ-05`)

| Flow | Target Volume | Window | Sustained Rate | Design Peak / Bottleneck Notes |
|---|---|---|---|---|
| **Result Lookups** | 20 lakh (2,000,000) | 1 hour (first hour) | **556 req/s** | Design for **10–20× burst** (**5,560–11,100 req/s**) in minutes 0–5 post-release. Served from `query_svc` in-memory LRU + pipelined Redis precomputed JSON bytes (`~1 KB` payload = ~5–11 MB/s egress). |
| **Notifications** | 9 lakh (900,000) | 30 minutes | **500 msg/s** needed | SMS max = **100/s** (180,000 max in 30 min). Waterfall targets: Email ≥ 400/s + WhatsApp ≥ 150/s + SMS 95/s (with Redis token-bucket headroom). |
| **OMR Scan Uploads** | 2 lakh sheets/night | ~8 hours | **~7 sheets/s** | At ~500 KB/image = **~100 GB/night** (~3.5 MB/s sustained, ~35 MB/s burst across 30 hubs). Streamed to MinIO via presigned/offset chunks; never buffered whole in service RAM. |
| **Admit Card PDFs** | 9 lakh PDFs | 48 hours | **~5.2 PDFs/s** | Spiky post-allocation burst: target **50–100 PDFs/s** across scalable `admitcard` workers (~150 KB/PDF = ~135 GB total S3 storage). |
| **Seat & Allocation** | 450 centres × 3 shifts × 200–1,200 seats | Batch run | **~9–16 lakh seat rows** | Total seat capacity 270k–1.62M rows. Pure in-memory deterministic core runs 9L candidates in seconds; staging + chunked DB copy (`COPY`/batch insert) completes within minutes. |
| **Scoring & Rescoring** | 9 lakh sheets × 150 questions | Batch / rescore | **~135M question evaluations** | Compact 150-byte/byte-packed answer vectors (~135 MB total). Batched chunk workers (1,000 sheets/chunk) at ~2,000–5,000 sheets/s clear 9L rescore in 3–8 minutes. |

---

## 6. Domain Glossary (`REQ-08`)

- **Roll Number:** Unique, deterministic, check-digit-protected candidate identifier issued per exam cycle upon registration submission.
- **Shift:** One of the 3 scheduled exam sessions spread across 2 days (`SHIFT_1`, `SHIFT_2`, `SHIFT_3`), each with its own distinct 150-question paper.
- **KeySet:** An atomic, immutable versioned collection covering all three shift papers together (`PROVISIONAL`, `REVISED`, `FINAL`) so shifts never drift out of sync.
- **Revision:** An immutable, hash-chained numbered snapshot of published results (`r1`, `r2`, …) with explicit reason and parent link; corrections always create a new revision.
- **Lane (Queue Priority Lane):** Separate RabbitMQ queues (`render.urgent` vs `render.bulk`) ensuring single-candidate regenerations jump ahead of 9-lakh batch runs.
- **Seat Class:** Classification of a materialised seat (`STANDARD`, `GROUND_FLOOR`, `SCRIBE_ADJACENT`) used by Phase 1 accessibility placement.
- **Hub:** One of 30 district scanning centres authenticated to upload OMR sheet batches and manifests.
- **Batch:** A manifest-tracked group of OMR sheet images uploaded by a hub (`(hubId, batchId)` idempotent).
- **Sheet Serial:** Unique physical/barcode identifier printed on each OMR sheet; primary deduplication key (`D-18`).
- **Quarter-Mark:** Integer unit equal to `0.25` marks (`+1` mark = `+4` quarter-marks; `−0.25` mark = `−1` quarter-mark), avoiding IEEE-754 floating-point drift.
- **Paise:** Integer unit equal to `₹0.01` (`₹500` = `50000` paise; `₹100` = `10000` paise).
