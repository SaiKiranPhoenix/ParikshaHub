# ADR-001: RabbitMQ as Message Broker + Audit Ledger for Replay

- **Status:** Accepted
- **Context:** ParikshaHub requires competing workers, urgent vs bulk priority lanes (admit card photo updates jumping a 9-lakh queue), native dead-letter queues (DLQ), exponential backoff retries, prefetch back-pressure, and event replay for read-model and merit-list rebuilds (`SC-18`).
- **Decision:** Use **RabbitMQ** (topic exchange `parikshahub.events`, quorum work queues, TTL retry queues + DLX/DLQ, separate `.urgent` and `.bulk` queues) combined with `parikshahub_audit_svc` as an append-only, hash-chained Postgres event ledger with a cursor-based NDJSON replay API.
- **Alternatives Rejected:** Apache Kafka (heavier operational footprint on a single VM, no native per-message DLQ or priority lane semantics without extra consumer machinery).
- **Consequences:** Workers get native prefetch, ack/nack, and priority queues; full historical replay is decoupled into `parikshahub_audit_svc`.
