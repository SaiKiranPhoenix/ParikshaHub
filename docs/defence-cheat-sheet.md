# Live-Defence Cheat Sheet (`INT-01`, `INT-03`, `INT-04`)

---

## 1. Per-Service One-Page Summary (`INT-01`)

| Service | Owns | Events Out / In | Failure & Crash Recovery | Key Invariants |
|---|---|---|---|---|
| `gateway_svc` | Deny-by-default routing, JWKS cache, correlation IDs | Out: HTTP -> services | Upstream timeout `504`; only GET retried safely | `INV-10`, RBAC |
| `identity_svc` | Users, argon2id creds, OTP challenges, Ed25519 JWT/JWKS, refresh families | Out: HTTP tokens/JWKS | Refresh reuse revokes whole token family immediately | AuthN / RBAC |
| `control_svc` | Authoritative `VirtualClock`, exam config, 30/450/3200/40 catalogue | Out: `control.clock.changed.v1`, `control.exam-config.published.v1` | `strict-prod` blocks virtual clock mutations | `D-21` time source |
| `registration_svc` | Draft/submitted apps, check-digit rollNo, S3 photo versions, waivers | Out: `application.submitted`, `photo-updated` · In: `payment.fee.settled` | Outbox tx commits state + event together | `INV-10` ownership |
| `payments_svc` | Fee/objection attempts, raw callbacks, double-entry paise ledger | Out: `payment.fee.settled.v1` · In: `objection.decided` | Partial unique blocks 2nd active order; status query tie-break (`D-02`) | `INV-01` money |
| `allocation_svc` | Centres, seats, runs, `assignments` (`core.ts` pure deterministic fn) | Out: `allocation.seat.assigned.v1/v2`, `centre.cancelled` | Re-run with same inputs yields identical `output_fingerprint` | `INV-02`, `INV-03` |
| `admitcard_svc` | PDF/QR rendering (`pdfkit`), leased bulk partitions, urgent lane | Out: `card.generated`, `card.invalidated` · In: `seat.assigned`, `photo-updated` | Crash mid-partition -> lease expires -> sweeper finishes (`SC-04`) | `INV-08` invalidation |
| `scanning_svc` | Hub manifests, resumable `HEAD/PATCH` uploads, D-18 conflict, quarantine | Out: `sheet.stored`, `sheet.read`, `quarantined`, `needs-review` | Broken 40% upload resumes at offset; corrupt image isolated (`SC-16`) | `INV-04`, `D-18` |
| `attendance_svc` | Append-only centre attendance events folded deterministically | Out: `candidate.marked`, `anomaly.sheet-for-absent`, `shift.closed` | Out-of-order / late sync folds via `(eventTime, centreSeq)` tie=`PRESENT` | `D-19`, `SC-15` |
| `answerkey_svc` | Atomic 3-shift KeySets, diff manifests, objection adjudication | Out: `version.published`, `version.finalised`, `objection.decided` | Published KeySets immutable; objection refund keyed by line ID (`D-12`) | `D-11`, `D-12` |
| `scoring_svc` | Replicated KeySets, quarter-mark `scoreSheet`, provenance, chunked rescore | Out: `sheet.scored`, `sheet.withheld`, `rescore.completed` | Worker crash mid-rescore recovers via chunk leases (`SC-11`) | `INV-04`, `INV-05` |
| `merit_svc` | Versioned normalisation policies (`decimal.js`), rank list, post selection | Out: `normalisation.completed`, `ranklist.built`, `selection.decided` | Refuses normalisation if review pending or attendance open (`D-09`) | `D-09`, `D-10`, `D-23` |
| `results_svc` | Gate evaluator, gzip shards, atomic scheduler, immutable hash-chained revisions | Out: `result-set.staged`, `published`, `revision.published` | DB triggers deny `UPDATE/DELETE`; previous revision stays live on pipeline fail | `INV-06`, `INV-07` |
| `notification_svc` | Channel waterfall, `UNIQUE(req, channel)` deliveries, unreached sweeper | Out: `delivery.state-changed` · In: `result-set.published`, etc. | `SENDING` committed before call -> `UNKNOWN` escalates to next channel (`D-16`) | `INV-09`, `D-15` |
| `department_svc` | Per-dept gap-free `seq` stream, Ed25519 signed webhook push, catch-up feed | Out: `delivery.acknowledged` · In: `selection.decided`, `revision.published` | Dept down for 24h recovers in exact monotonic order via `/dept/feed` | `D-17`, `SC-14` |
| `query_svc` | Embargoed result lookup, constant-time DOB check, QR verify read model | In: `#` projection stream (Zero synchronous upstream calls!) | Scoring/merit/results offline -> lookups stay fast (`SC-12`) | `INV-06`, `INV-08`, `INV-10` |
| `audit_svc` | Append-only hash-chained `event_log`, Merkle seal, NDJSON replay | In: `#` on `parikshahub.events` | Detects tampering at exact broken sequence (`SC-18` replay rebuild) | `INV-07`, `AUD-02` |

---

## 2. "Why Is X Here?" Rationales (`INT-03`)

- **Why Two Redis Instances (`redis-cache` vs `redis-state`)?** `redis-cache` uses `allkeys-lru` for high-churn result lookup responses so cache spikes never evict `release_pointer`, distributed SMS token buckets, job leases, or `VirtualClock` kept in `redis-state` (`noeviction` + `AOF`).
- **Why RabbitMQ Instead of Kafka?** Native per-queue TTL retry queues (`5s -> 30s -> 300s`), dead-letter exchanges (`.dlq`), competing consumers, and priority lanes (`urgent` vs `bulk`), with replayability still guaranteed cleanly via `parikshahub_audit_svc`.
- **Why MinIO (S3)?** Streams ~100 GB/night OMR sheets and 9 lakh pre-rendered PDFs out of PostgreSQL and supports horizontal multi-worker statelesness via `@aws-sdk/client-s3`.
- **Why Mailpit?** Provides a deterministic local SMTP sink + HTTP API to test Email in the 3-channel waterfall (`INV-09`, `D-15`) without external SMTP throttling/cost.
- **Why Caddy?** Zero-config auto-TLS reverse proxy serving the static React+Nginx SPA cleanly alongside `/api/*` and `/v/*`.
