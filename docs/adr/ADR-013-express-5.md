# ADR-013: Express 5 HTTP Framework

- **Status:** Accepted
- **Context:** The brief explicitly names Express. Hot-path result lookups are Redis/memory-bound rather than HTTP-router-bound.
- **Decision:** Standardise on **Express 5** via `@parikshahub/http` (native async error handling, Helmet, Zod validation, RFC 7807 `problem+json` error responses, `/healthz`, `/readyz`, `/metrics`, graceful shutdown), keeping the result-lookup middleware chain minimal.
- **Alternatives Rejected:** Fastify / Hono (micro-benchmark edge does not justify deviating from the brief's named framework).
- **Consequences:** Compliant with brief, familiar to reviewers, and clean async error propagation.
