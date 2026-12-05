# ADR-006: Injected Virtual Clock and Ban on Direct Wall-Clock Reads

- **Status:** Accepted
- **Context:** Critical platform mechanics depend on time: application windows, late payment callbacks (+1 hour), attendance syncs (hours late), and exact-minute result publication (`T−1s` embargo vs `T`). Waiting real hours in tests is unacceptable.
- **Decision:** All services inject `Clock` (`@parikshahub/clock`): `SystemClock` in normal mode, `VirtualClock` in unit/property tests, and `RemoteClock` synced with `parikshahub_control_svc` (`redis-state` + pub/sub, ≤250 ms convergence) in Compose. ESLint forbids `Date.now()` and `new Date()` outside `@parikshahub/clock`.
- **Alternatives Rejected:** Calling `Date.now()` directly or mutating OS container clocks (breaks TLS/DB timers and cannot run cleanly across containers).
- **Consequences:** Full end-to-end embargo, deadline, and late-callback scenarios execute deterministically in seconds.
