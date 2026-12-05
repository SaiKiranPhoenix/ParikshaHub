# ADR-004: Transactional Outbox and Idempotent Inbox Pattern

- **Status:** Accepted
- **Context:** State mutations and event publication must never diverge, even if a service crashes immediately after committing a DB transaction or if RabbitMQ redelivers a message.
- **Decision:** Every domain service uses `@parikshahub/outbox` (persisting events into `outbox_events` inside the **same** DB transaction as domain state, relayed via `FOR UPDATE SKIP LOCKED` with publisher confirms) and `@parikshahub/inbox` (`processed_events(event_id, consumer)` primary key insert inside the consumer's transaction).
- **Alternatives Rejected:** Direct RabbitMQ publish inside HTTP/worker handlers (vulnerable to dual-write inconsistency on crash/network timeout).
- **Consequences:** Guarantees at-least-once delivery from producers and effectively-once processing on consumers.
