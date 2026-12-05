# ADR-002: Single Postgres Cluster with Isolated Database and Role per Service

- **Status:** Accepted
- **Context:** Brief requires PostgreSQL and strict service data ownership ("nothing reads another service's database"). Running 16 separate Postgres containers on one VM wastes memory and operational complexity.
- **Decision:** Run a single PostgreSQL cluster with **one dedicated database and one least-privilege login role per service**, provisioned by `infra/postgres/init.sql`. Cross-service data flows exclusively through domain events or explicit internal/public APIs.
- **Alternatives Rejected:** Shared single database with schemas (easy to accidentally `JOIN` across boundaries); 16 independent Postgres containers (excessive RAM overhead on a single host).
- **Consequences:** Database boundary isolation is cryptographically/permission-enforced at the PostgreSQL authentication layer while keeping single-host RAM usage practical.
