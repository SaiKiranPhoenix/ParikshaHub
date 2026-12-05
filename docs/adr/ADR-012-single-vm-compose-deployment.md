# ADR-012: Single-VM Docker Compose Deployment with Caddy Edge

- **Status:** Accepted
- **Context:** The assessment requires one-command startup (`docker compose up --build`) from a fresh clone with only Docker installed on the reviewer's machine, plus a public HTTPS deployment.
- **Decision:** Package all services, workers, simulators, databases, observability (`obs` profile), and `tools` runner into a root `docker-compose.yml` fronted by Caddy (automatic TLS, HTTP/2, static UI serving, reverse proxy to gateway).
- **Alternatives Rejected:** Kubernetes/Helm (excessive boilerplate for single-VM assessment and violates zero-host-tool simplicity).
- **Consequences:** Reviewers run the entire platform, tests, and scenario runner with zero host dependencies.
