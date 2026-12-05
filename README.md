# ParikshaHub

> End-to-end public examination lifecycle platform for the **Saptagiri State Recruitment Board** — engineered for scale, strict accounting, deterministic allocation, embargoed result publishing, and resilient distributed workflows.

---

## 1. Quick Start (One-Command Compose Stack)

### Prerequisites
- Docker Engine / Docker Desktop with Compose v2 (`docker compose`)
- Node.js `24.15.0` & `pnpm 11.x` (for local workspace builds/tests without containers)

### Run the Full P0 Stack
```bash
cp .env.example .env
docker compose up --build -d
```

> **Minimum RAM (`INF-15`):** `8 GB` host RAM recommended (`docker-compose.yml` sets per-container memory caps so the default stack fits in ~5.5 GB).
> **Note on `parikshahub-ops-sidecar` (`INF-17`):** Restricted to `parikshahub-*` containers and authenticated with `OPS_SIDECAR_TOKEN` for demo/chaos drills only (`ENABLE_OPS_SIDECAR=false` disables mutations in strict production).

- **Portal UI & Unified Edge:** http://localhost (Caddy reverse proxy to static Nginx UI + API Gateway)
- **Gateway API Direct:** http://localhost:3000
- **RabbitMQ Management:** http://localhost:15672 (`parikshahub` / `parikshahub_amqp_dev`)
- **MinIO Console:** http://localhost:9001 (`parikshahub_minio` / `parikshahub_minio_dev_secret`)
- **Mailpit SMTP UI:** http://localhost:8025
- **Optional Observability Profile (Jaeger, Prometheus, Grafana):**
  ```bash
  docker compose --profile obs up -d
  ```
  - Grafana: http://localhost:3001 · Jaeger: http://localhost:16686 · Prometheus: http://localhost:9090

---

## 2. Running Tests, Scenarios & Load Tests (Containerized)

### Workspace Tests (Host or Tools Container)
```bash
# Host (Node 24 + pnpm)
pnpm build
pnpm lint
pnpm typecheck
pnpm test

# Inside Compose tools container (zero host Node/pnpm/k6 required)
docker compose run --rm tools test
docker compose run --rm tools scenarios run all --seed 42 --scale small
docker compose run --rm tools loadtest
# Or using dedicated k6 profile:
docker compose --profile loadtest run --rm loadtest
```

### Component Resilience & Clean Reset (`INF-12`, `INF-18`, `INF-19`)
```bash
# Verify least-privilege PostgreSQL role isolation across DBs
node tools/ops/compose-ops.mjs verify-isolation

# Kill and restart a single service while Gateway stays healthy
node tools/ops/compose-ops.mjs kill-restart parikshahub-scoring-svc

# Restart core services in shuffled order and verify convergence
node tools/ops/compose-ops.mjs random-order-boot

# Clean destructive reset of all persistent volumes (Postgres, Redis-state, RabbitMQ, MinIO, Caddy)
docker compose down -v --remove-orphans
```

### Seeded Scenario Runner (`tools/parikshahub_scenarios`)
Same `--seed` guarantees identical synthetic applicants, centres, OMR ground truth, fault injection schedules, and verdicts (`SC-01, SC-02, SC-03, SC-04, SC-07, SC-10, SC-12, SC-16` plus `INV-01..10`):

```bash
# Run built CLI directly
node tools/parikshahub_scenarios/dist/cli.js run all --seed 42 --scale small

# Or single scenario / JSON output / live HTTP smoke target
node tools/parikshahub_scenarios/dist/cli.js run SC-02 --seed 42 --scale large --json
node tools/parikshahub_scenarios/dist/cli.js run all --seed 42 --target http://localhost

# Inside Compose
docker compose run --rm scenarios run all --seed 42 --scale small
```

---

## 3. Scaling Workers Horizontally

Stateless queue workers (`parikshahub-admitcard-svc`, `parikshahub-scoring-svc`, `parikshahub-query-svc`) bind zero fixed host ports and use Redis leases (`FOR UPDATE SKIP LOCKED` / lease expiry sweeping), so you can scale replicas cleanly at runtime:

```bash
docker compose up -d --scale parikshahub-admitcard-svc=4 --scale parikshahub-scoring-svc=4 --scale parikshahub-query-svc=3
```

---

## 4. Seeded Demo Credentials (12 Roles)

Available on `/login` with one-click Fill buttons (local dev accounts seeded by `parikshahub_identity_svc`):

| Role | Login Type | Account / Identifier | Password / OTP Hint |
|---|---|---|---|
| `candidate` | OTP | `9000000001` | Read latest 6-digit OTP from `GET /api/public/auth/dev-inbox/9000000001` (auto-filled in UI) |
| `controller` | Staff | `controller` | `Demo@Pass2026!` |
| `finance` | Staff | `finance` | `Demo@Pass2026!` |
| `subject_expert` | Staff | `expert` | `Demo@Pass2026!` |
| `scanning_ops` | Staff | `scanops` | `Demo@Pass2026!` |
| `reviewer` | Staff | `reviewer` | `Demo@Pass2026!` |
| `department` | Staff | `dept_01` | `Demo@Pass2026!` |
| `helpdesk` | Staff | `helpdesk` | `Demo@Pass2026!` |
| `chairman` | Staff | `chairman` | `Demo@Pass2026!` |
| `sysops` | Staff | `sysops` | `Demo@Pass2026!` |
| `admin` | Staff | `admin` | `Demo@Pass2026!` |
| `hub` | Staff | `hub_01` | `Demo@Pass2026!` |

---

## 5. Architecture & Repository Layout

- **`apps/parikshahub_ui`**: React 19 + Vite + TypeScript + Tailwind static SPA served by Nginx + Caddy.
- **`packages/@parikshahub/*`**: Core shared libraries (`config`, `ids`, `clock`, `money`, `marks`, `crypto`, `contracts`, `events`, `db`, `outbox`, `inbox`, `queue`, `storage`, `telemetry`, `http`, `idempotency`, `authz`, `testkit`).
- **`services/parikshahub_*_svc`**: Domain microservices (`control`, `identity`, `gateway`, `registration`, `payments`, `allocation`, `admitcard`, `scanning`, `answerkey`, `scoring`, `merit`, `results`, `query`) — each owning its isolated PostgreSQL DB & least-privilege role.
- **`simulators/parikshahub_sim_*_svc`**: Seeded fault-injectable simulators (`payment`, `hub`).
- **`tools/parikshahub_scenarios` & `tools/board_progress`**: Seeded scenario runner and live `COMPLETION_BOARD.md` progress verifier.

---

## 6. Documentation Index

| Document | Description |
|---|---|
| [COMPLETION_BOARD.md](./COMPLETION_BOARD.md) | Master 516-task implementation checklist, locked decisions `D-01..D-23`, and honest verification state |
| [docs/requirements.md](./docs/requirements.md) | Derived requirements (`R-001..R-036`), conflict register, open questions, numeric budgets, glossary |
| [docs/solution.md](./docs/solution.md) | System architecture (Mermaid), bounded contexts, invariants `INV-01..10` & scenario matrix `SC-01..18` |
| [docs/adr/README.md](./docs/adr/README.md) | Architecture Decision Records (`ADR-001`..`ADR-013`) |
| [docs/openapi.yaml](./docs/openapi.yaml) | Public, candidate, hub, department, and staff OpenAPI 3.1 contract generated from Zod |
| [docs/events.md](./docs/events.md) | Complete 42-event catalogue, RabbitMQ queues/retries/DLQs, and Ed25519 department verification |
| [docs/operations.md](./docs/operations.md) | Deployed topology, queue drain math, bottlenecks ("what breaks first"), release plans, runbooks |
| [docs/security.md](./docs/security.md) | PII inventory (`REQ-10`), assumptions log (`REQ-11`), STRIDE threat model (`REQ-12`) |
| [docs/er-diagrams.md](./docs/er-diagrams.md) | Domain ER diagrams across services (`DOC-07`) |
| [docs/defence-cheat-sheet.md](./docs/defence-cheat-sheet.md) | Live-defence per-service summary & dependency rationale (`INT-01`, `INT-03`) |
| [docs/dependencies.md](./docs/dependencies.md) | Approved dependencies, infrastructure choices, and rejected alternatives |
| [docs/ai-usage.md](./docs/ai-usage.md) | Module-by-module AI generation and human verification log |

---

## 7. Contributing (`REPO-11`: Adding a Service, Event, or Migration)

1. **Git Discipline:** Never commit directly to `main` or `develop`. Create a dedicated kebab-case branch from `develop`, use Conventional Commits (`<= 100` char header), update [COMPLETION_BOARD.md](./COMPLETION_BOARD.md), run `node tools/board_progress/index.mjs --write`, and merge `--no-ff` back into `develop`.
2. **Add a Service:** Run `pnpm create:service <name>`, register the package in root `tsconfig.json`, and configure its dedicated DB/role in `infra/postgres/init-databases.sh` and `docker-compose.yml`. Always inject `Clock` (`@parikshahub/clock`); never use `Date.now()` or `new Date()`.
3. **Add or Version an Event:** Define the Zod schema ending in `.v<N>` in `packages/@parikshahub/contracts`, bind queue routing in `infra/rabbitmq/definitions.json`, document it in `docs/events.md`, and register any consumer upgrade path in `@parikshahub/upcasters`.
4. **Add a Migration:** Place forward SQL migrations in `services/<svc>/migrations/NNN_*.sql`; follow expand/contract discipline so rolling upgrades never break active consumers.

---

## 8. Operational & Environment Status Notes

- **URLs:** Public deployment URL and walkthrough video URL will be added upon VM provisioning (`OPS-01`..`OPS-04`, `VID-04`).
- **Docker Compose Verification:** Compose topology is validated via `docker compose config -q`; full multi-container live verification awaits a running Docker daemon (`COMPLETION_BOARD.md` tracks runtime items honestly as unticked until verified live).
