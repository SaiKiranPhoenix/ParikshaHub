# ADR-003: Drizzle ORM and Raw SQL Concurrency Primitives

- **Status:** Accepted
- **Context:** Core invariants depend on PostgreSQL-specific concurrency and integrity features: `FOR UPDATE SKIP LOCKED` (outbox/chunk workers), partial unique indexes (one active payment attempt), advisory locks (allocation/publication singletons), `ON CONFLICT` upserts, and immutability triggers (`result_revisions`).
- **Decision:** Use **Drizzle ORM + drizzle-kit** with `pg` / `postgres.js` for typed schema definitions, migrations, and SQL-faithful queries.
- **Alternatives Rejected:** Prisma (obscures locking clauses, partial unique indexes, and triggers behind heavy client-engine abstractions).
- **Consequences:** Full TypeScript type safety paired with direct control over SQL execution plans and locking semantics.
