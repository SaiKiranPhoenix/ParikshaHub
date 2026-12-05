# ADR-005: Time-Sortable UUIDv7 / ULID Identifiers

- **Status:** Accepted
- **Context:** Large tables (`seats`, `sheets`, `scores`, `outbox_events`, `event_log`) hold 9–16 lakh+ rows. Random UUIDv4 causes B-tree page splits and fragmentation, while raw sequential integers leak counts and create coordination bottlenecks across distributed producers.
- **Decision:** Standardise on time-sortable **UUIDv7** (with ULID parsing compatibility where needed) via `@parikshahub/ids` with branded TypeScript ID types.
- **Alternatives Rejected:** UUIDv4 (index fragmentation at scale); auto-increment bigints as public IDs (enumeration exposure).
- **Consequences:** Locality-friendly B-tree inserts, natural chronological sorting, and safe external identifiers.
