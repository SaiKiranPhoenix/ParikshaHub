# ADR-011: Isolated CQRS Read Models & Embargoed Release Pointer

- **Status:** Accepted
- **Context:** Result day drives 20 lakh lookups in the first hour while scoring/merit/results must remain isolated and protected, and nothing may leak before minute `T`.
- **Decision:** `parikshahub_query_svc` maintains its own Postgres read DB and `redis-cache` populated solely via events (never calling write services). Staged results pre-warm hidden keys before `T`; every lookup checks **both** an atomic `release_pointer` in `redis-state` and `Clock >= publishAt`.
- **Alternatives Rejected:** Gateway querying `results_svc` or `scoring_svc` directly (violates isolation and fails `SC-12` outage survival).
- **Consequences:** Lookups stay fast and healthy even if scoring, merit, results, and notification services are completely stopped.
