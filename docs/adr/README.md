# Architecture Decision Records (ADRs)

| ADR | Title | Status |
|---|---|---|
| [ADR-001](./ADR-001-broker-rabbitmq.md) | RabbitMQ as Message Broker + Audit Ledger for Replay | Accepted |
| [ADR-002](./ADR-002-database-isolation.md) | Single Postgres Cluster with Isolated Database and Role per Service | Accepted |
| [ADR-003](./ADR-003-orm-drizzle.md) | Drizzle ORM and Raw SQL Concurrency Primitives | Accepted |
| [ADR-004](./ADR-004-outbox-inbox.md) | Transactional Outbox and Idempotent Inbox Pattern | Accepted |
| [ADR-005](./ADR-005-time-sortable-ids.md) | Time-Sortable UUIDv7 / ULID Identifiers | Accepted |
| [ADR-006](./ADR-006-virtual-clock.md) | Injected Virtual Clock and Ban on Direct Wall-Clock Reads | Accepted |
| [ADR-007](./ADR-007-ed25519-signing.md) | Ed25519 Signing with `kid` and JWKS | Accepted |
| [ADR-008](./ADR-008-notification-waterfall.md) | Multi-Channel Notification Waterfall & Duplicate Prevention | Accepted |
| [ADR-009](./ADR-009-normalisation-policy.md) | Versioned Normalisation Policy & Exact Arithmetic | Accepted |
| [ADR-010](./ADR-010-allocation-algorithm.md) | Deterministic Two-Phase Centre Allocation & Minimal Cancellation | Accepted |
| [ADR-011](./ADR-011-cqrs-read-models.md) | Isolated CQRS Read Models & Embargoed Release Pointer | Accepted |
| [ADR-012](./ADR-012-single-vm-compose-deployment.md) | Single-VM Docker Compose Deployment with Caddy Edge | Accepted |
| [ADR-013](./ADR-013-express-5.md) | Express 5 HTTP Framework | Accepted |
