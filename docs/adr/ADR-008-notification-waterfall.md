# ADR-008: Multi-Channel Notification Waterfall & Duplicate Prevention

- **Status:** Accepted
- **Context:** Sending 9 lakh notifications within 30 minutes requires ~500 msg/s, whereas SMS is capped at 100 msg/s (max 1.8 lakh in 30 min) and drops 2% silently. WhatsApp is reliable but costly with late receipts.
- **Decision:** Implement a configurable **channel waterfall** (`Email → WhatsApp (opted-in, budget-capped) → SMS (throttled via Redis token bucket)`). Before any vendor call, persist `deliveries` in `SENDING` state with `UNIQUE(request_id, channel)`. Crashes leave `UNKNOWN` and escalate to the *next* channel rather than retrying the same channel.
- **Alternatives Rejected:** SMS-only (mathematically impossible in 30 min); blind retry on timeout (causes duplicate SMS/WhatsApp sends).
- **Consequences:** Guarantees ≤1 send per channel (`INV-09`) and 100% candidate coverage via unreached sweeper + portal inbox.
