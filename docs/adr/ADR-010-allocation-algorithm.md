# ADR-010: Deterministic Two-Phase Centre Allocation & Minimal Cancellation

- **Status:** Accepted
- **Context:** Allocation must respect accessibility priorities, handle 9 lakh+ candidates deterministically (`INV-03`), never breach seat capacities (`INV-02`), and minimise disruption if a centre cancels 3 days before the exam (`SC-03`).
- **Decision:** Implement a pure I/O-free `allocation-core` ordered by `(submittedSeq, candidateId)`: Phase 1 places accessibility candidates onto ground-floor/scribe seats; Phase 2 places remaining candidates by preferences 1→2→3 across round-robin balanced shifts, followed by nearest-district overflow or explicit `UNALLOCATED`. Centre cancellation re-runs placement *only* for candidates of the cancelled centre-shifts excluding that centre. Results stage into run-scoped tables and promote atomically after SQL invariant verification.
- **Alternatives Rejected:** In-place mutable seat updates or global reshuffling on cancellation.
- **Consequences:** Zero partial runs visible, identical `output_fingerprint` on re-run, and exact minimal move set on cancellation.
