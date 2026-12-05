# ParikshaHub Operations Manual & Scale Analysis (`DOC-06`, `OPS-11..14`)

---

## 1. Deployed Topology & Infrastructure Boundaries

- **Edge & Static UI:** Caddy 2 (`caddy:2.9-alpine`) terminates HTTP/TLS, serves SPA routes from static Nginx (`parikshahub-ui:80` — zero Node runtime), and proxies `/api/*` and `/v/*` to `parikshahub-gateway-svc:3000`.
- **Identity & Data Isolation:** Single PostgreSQL 17 instance segmented into 16 service-owned databases and least-privilege roles (`infra/postgres/init-databases.sh`).
- **Dual Redis Tiers (`infra/redis/README.md`):**
  - `redis-cache` (`allkeys-lru`): evictable read projections (`result:{cycle}:{roll}`, hot QR tokens).
  - `redis-state` (`appendonly yes`, `noeviction`): durable `VirtualClock`, `release_pointer`, distributed SMS token bucket, and job chunk leases.
- **Event Bus & Queues (`infra/rabbitmq/definitions.json`):** Quorum queues bound to `parikshahub.events` with `max-length: 500000`, `overflow: reject-publish` back-pressure, 3 TTL retry tiers (`5s / 30s / 300s`), priority lanes (`admitcard.render.urgent` vs `admitcard.render.bulk`), and `.dlq` dead-letter queues.
- **Laptop & Single-VM Resource Budget (`INF-15`):** Compose services enforce per-container memory limits (`256M` per Node service, `512M` Postgres, `512M` RabbitMQ, `384M` MinIO, `256M` per Redis). **Minimum host RAM:** `8 GB` recommended (`~5.5 GB` active default footprint; `~6.8 GB` with `--profile obs`).

---

## 1b. PostgreSQL Tuning & Partitioning Notes (`INF-21`, `XC-26`)

| Parameter / Table | Local Laptop Default | Production 9L-Scale Recommendation | Rationale |
|---|---|---|---|
| `shared_buffers` | `128MB` (512M container limit) | `25%` of host RAM (e.g. `4GB–8GB` on `16–32GB` DB VM) | Keeps hot `seats`, `assignments`, `payment_attempts`, and `query` indexes resident |
| `work_mem` / `maintenance_work_mem` | `4MB` / `64MB` | `32MB` / `512MB` | Avoids disk spills during 9L allocation staging joins & index creation |
| `wal_level` / `max_wal_size` | `replica` / `1GB` | `replica` / `8GB`, `checkpoint_completion_target = 0.9` | Smooths write bursts during 9L scoring/rescoring and bulk outbox inserts |
| `autovacuum` (`outbox_events`, `scores`, `sheets`) | PG 17 defaults | `autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_analyze_scale_factor = 0.01`, `autovacuum_naptime = 10s` | Prevents dead-tuple bloat on high-churn `outbox_events` (`published_at` updates) and `rescore_chunks` |
| Connection Budget | `max: 20` per pool | Place PgBouncer (`transaction` pooling) in front of PG when scaling workers > 4 replicas | Keeps total backend PG connections bounded under `max_connections` |

---

## 2. Scaling Model, Bottlenecks ("What Breaks First"), & Drain Math

### 2.1 Result-Day Peak (`20 lakh lookups / hour`)
- **Arithmetic:** `2,000,000 / 3,600 = ~556 RPS average`; first-5-minute spike (`10×–20×` burst) = **`5,500–11,000 RPS`**.
- **Gateway Minimal Hot Path (`GW-11`):** `/api/public/results/lookup`, `/api/public/verify/:token`, and `/v/:token` mount ahead of generic RBAC/JWT/JWKS/Idempotency-Key policy resolution, executing only: correlation/trace header -> maintenance flag check (1s cached) -> `LOOKUP` token-bucket limiter -> `query` bulkhead & circuit breaker -> upstream `query_svc`. Measured in-process Supertest overhead is `< 2 ms` per request.
- **Isolation Proof (`SC-12`):** `parikshahub_query_svc` performs zero synchronous HTTP/RPC calls to scoring, merit, or results services (`minimalHotPath: true`), reading strictly from Redis / local read DB gated by `release_pointer + Clock`.
- **What Breaks First:** Single `query_svc` Node event loop saturates around ~2,500–3,500 JSON RPS before Postgres connection pool or network bandwidth saturates; scaling `query_svc` replicas `1 -> 2 -> 4` behind Caddy + Redis LRU keeps p95 latency sub-100ms.
- **Result-Day Plan:**
  1. Pre-warm gzip result shards in `redis-cache` under hidden staged keys (`T - 30m`), verifying item counts & SHA-256 hash.
  2. Flip single atomic `release_pointer` at `T` (advisory lock ensures exact-once publish across scheduler replicas).

### 2.2 Admit Card Window (`9 lakh PDFs / 48 hours`)
- **Arithmetic:** `900,000 / (48 × 3,600) = ~5.2 PDFs/s` sustained average; burst target `~50–100 PDFs/s`.
- **Per-Worker Throughput (`pdfkit` + QR):** ~15–25 PDFs/s per CPU core (excluding headless Chromium overhead).
- **Workers Needed:** `2–4` stateless `parikshahub_admitcard_svc` bulk workers easily finish 9 lakh cards in 3–6 hours with margin, while a dedicated `render.urgent` worker ensures photo updates and centre cancellations (`SC-05`) complete in `< 2s`.
- **Crash Safety:** Workers claim leased partitions with TTL heartbeats; killed workers lose lease on timeout and peers resume seamlessly (`SC-04`).

### 2.3 Notification Waterfall (`9 lakh in 30 min = 500/s vs. SMS 100/s + 2% Drop`)
- **Why SMS Alone Fails:** Maximum theoretical SMS throughput at `100 msgs/s` over 30 minutes is `100 × 1,800 = 180,000` (20% of 9 lakh).
- **Mitigation (`D-15`, `D-16`):**
  1. **Channel Waterfall:** Email (primary fast path) + Opted-in WhatsApp (`budget-capped`) + Throttled SMS (`redis-state` token bucket <= `100/s`) + Portal Inbox last-resort guarantee.
  2. **Exactly-Once Per Channel:** Persist `SENDING` before vendor HTTP call; mid-call crash transitions to `UNKNOWN`, forbidding same-channel retry and escalating cleanly via `sweepUnreached()` (`INV-09`).

---

## 3. Correctness Guarantees (Marks & Money)

- **Money (Paise Integer + Double-Entry Ledger):** All fees (`50000` paise) and objection fees (`10000` paise) settle with `SUM(DEBIT) == SUM(CREDIT)`. Partial unique index blocks concurrent attempts (`D-01`).
- **Marks (Quarter-Marks `×4`):** Exact integer sums (`n, Σx, Σx²`) avoid IEEE-754 accumulation error across 9 lakh scripts; `decimal.js` `ROUND_HALF_UP` applies only on final normalised output (`D-10`).

---

## 4. Operational Runbooks

| Incident | Detection Signal | Mitigation & Safe Recovery |
|---|---|---|
| **Worker Stuck / Crashed** | Heartbeat lease expires in Redis; `queue_consumers == 0` | Wait for lease TTL sweeper (or restart `docker compose restart <svc>`); partition/chunk safely re-queued with zero duplicate side effects |
| **DLQ Growth (`*.dlq > 0`)** | Prometheus alert / RabbitMQ Management depth > 0 | Inspect dead-letter headers (`x-death`, error trace); deploy schema/data fix; shovel back to main queue |
| **Projection Lag (`x-parikshahub-projected-at`)** | Query lag > 5s before publication | Scale `parikshahub-query-svc` consumers; if corrupted, rebuild via blue/green replay from `parikshahub_audit_svc /audit/replay` |
| **Department Endpoint Down** | HTTP 5xx / timeout on per-department dispatcher | Other departments unaffected (isolated streams); exponential backoff + automatic monotonic catch-up via `GET /dept/feed?after=<seq>` |
| **Payment Mismatch** | Gateway callback disagrees with status query (`mismatchRecorded=true`) | `parikshahub_payments_svc` uses status query as tie-breaker (`D-02`) and records mismatch flag for Finance console triage |
| **Revised Key Pipeline Stuck** | Step timeout in rescore/norm pipeline | Previous published revision remains untouched and live (`D-14`); resume or abort chunk run without partial visibility |

---

## 5. Rough Cost Estimates (Single-VM Demo vs. Full Real-Scale Estimate)

> *Note: Figures below are **engineering extrapolations** (`LOAD-06`) pending live benchmark capture on deployed cloud hardware.*

- **Demo Deployment (1 VM, 8 GB RAM / 4 vCPU + Auto-TLS Caddy):** ~\$40–\$60/month (all containers, Postgres, dual Redis, RabbitMQ, MinIO, Mailpit).
- **Real-Scale Exam Month Estimate (9 Lakh Candidates):**
  - Compute (Managed Kubernetes / VMs for Gateway, Query replicas, Workers): ~\$450–\$700/mo during peak exam weeks (autoscale down idle months)
  - Managed PostgreSQL (High-IOPS + Read Replica) + Managed Redis Cluster: ~\$350–\$550/mo
  - Object Storage + CDN (9L PDFs ~150 GB + OMR sheets ~100 GB/night -> ~500 GB + egress): ~\$120–\$250/mo
  - Messaging (Email + opt-in WhatsApp utility conversations + fallback SMS at ₹0.12–₹0.15/SMS): ~\$1,200–\$2,500 per cycle (campaign-driven)
