# ADR-007: Ed25519 Signing with `kid` and JWKS

- **Status:** Accepted
- **Context:** Access JWTs, admit-card QR tokens (`/v/{token}`), department webhook payloads, and official result exports must be cryptographically verifiable by third parties (and `query_svc` offline) without sharing symmetric secrets.
- **Decision:** Use **Ed25519** (`node:crypto`) with explicit `kid` key identifiers and JWKS endpoints (`identity_svc` for JWTs, `department_svc` / `admitcard_svc` for domain signatures).
- **Alternatives Rejected:** HS256 shared secrets (blast radius across services/departments); RSA-2048 (larger signatures, making dense QR codes slower to scan).
- **Consequences:** Compact signatures ideal for QR codes and headers, fast verification, clean key rotation with overlap windows.
