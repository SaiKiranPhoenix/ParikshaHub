# ADR-009: Versioned Normalisation Policy & Exact Arithmetic

- **Status:** Accepted
- **Context:** Floating-point arithmetic introduces rounding drift across execution orders, and normalisation rules (population vs sample SD, pooling, tie-breakers) must be auditable and adjustable via data.
- **Decision:** Store raw marks as integer **quarter-marks (`×4`)**, money as integer **paise**, shift aggregates as exact integer sums `(n, Σx, Σx²)`, and interpret normalisation policies from versioned policy records (`norm_v1`) using `decimal.js` with round half-up to 2 decimal places only at the final step.
- **Alternatives Rejected:** IEEE-754 `number` floats or hard-coded SQL `STDDEV_SAMP` expressions.
- **Consequences:** Normalisation and ranking are bit-for-bit reproducible regardless of worker concurrency or event replay order.
