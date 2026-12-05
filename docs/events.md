# Domain Events, Queues & Department Webhook Verification (`DOC-05`)

All asynchronous communication in ParikshaHub flows over RabbitMQ topic exchange `parikshahub.events` using **transactional outbox** (`@parikshahub/outbox`) on producers and **idempotent inbox** (`@parikshahub/inbox`) on consumers.

---

## 1. Envelope Format & Versioning Rules

Every event published to `parikshahub.events` conforms to `EventEnvelopeSchema` (`packages/@parikshahub/events`):

| Field | Type | Description |
|---|---|---|
| `id` | UUIDv7 | Unique event ID used as inbox idempotency key |
| `type` | `string` | Routing key ending in `.v<N>` (e.g. `allocation.seat.assigned.v1`) |
| `version` | `int` | Extracted integer version (`N`) |
| `occurredAt` | ISO-8601 + offset | Virtual/System Clock timestamp from `@parikshahub/clock` |
| `producer` | `string` | Service identifier (e.g. `parikshahub_payments_svc`) |
| `aggregateId` | `string` | Ordering key (`applicationId`, `examCycleId`, etc.) |
| `aggregateVersion` | `int` | Strictly monotonic per-aggregate sequence |
| `correlationId` | `string` | End-to-end request correlation ID |
| `causationId` | `string \| null` | Upstream event/command ID |
| `traceparent` | `string \| null` | W3C OpenTelemetry trace context |
| `payload` | `object` | Zod-validated schema from `@parikshahub/contracts` |

**Versioning discipline (`XC-01`):** Additive optional fields keep the same `.vN`; breaking structural changes introduce a new `.v(N+1)` (e.g. `allocation.seat.assigned.v1` → `allocation.seat.assigned.v2`) with dual-publishing and consumer upcasting during migration.

---

## 2. Complete Event Catalogue (42 Schemas in `@parikshahub/contracts`)

| Event Type | Producer | Primary Consumers | Purpose |
|---|---|---|---|
| `registration.application.submitted.v1` | `registration_svc` | `allocation_svc`, `query_svc`, `audit_svc` | Submitted application snapshot & check-digit Roll No |
| `registration.application.photo-updated.v1` | `registration_svc` | `admitcard_svc`, `query_svc`, `audit_svc` | Triggers urgent admit card regeneration on photo change |
| `registration.waiver.decided.v1` | `registration_svc` | `payments_svc`, `query_svc`, `audit_svc` | Authoritative fee-waiver approval/rejection |
| `payment.fee.settled.v1` | `payments_svc` | `registration_svc`, `allocation_svc`, `query_svc`, `audit_svc` | Fee settled with balanced integer-paise ledger proof |
| `payment.fee.refunded.v1` | `payments_svc` | `query_svc`, `audit_svc` | Exam fee refund settled |
| `payment.objection-fee.settled.v1` | `payments_svc` | `answerkey_svc`, `query_svc`, `audit_svc` | Settled objection fee (`₹100 × count`) enabling question challenge |
| `payment.objection-fee.refunded.v1` | `payments_svc` | `answerkey_svc`, `query_svc`, `audit_svc` | Upheld objection refund settled exactly once |
| `allocation.run.completed.v1` | `allocation_svc` | `query_svc`, `audit_svc` | Run completion with SHA-256 input & output fingerprints |
| `allocation.seat.assigned.v1` | `allocation_svc` | `admitcard_svc`, `notification_svc`, `query_svc`, `audit_svc` | Candidate seat assignment (flat fields) |
| `allocation.seat.assigned.v2` | `allocation_svc` | `admitcard_svc`, `query_svc`, `audit_svc` | Candidate seat assignment (`seat: {centreCode, shiftId, seatNo, seatClass}`) |
| `allocation.seat.released.v1` | `allocation_svc` | `admitcard_svc`, `query_svc`, `audit_svc` | Released seat upon centre cancellation or re-run |
| `allocation.centre.cancelled.v1` | `allocation_svc` | `admitcard_svc`, `attendance_svc`, `query_svc`, `audit_svc` | Cancelled venue metadata & affected candidate count |
| `admitcard.card.generated.v1` | `admitcard_svc` | `notification_svc`, `query_svc`, `audit_svc` | PDF rendered + Ed25519 QR token issued |
| `admitcard.card.invalidated.v1` | `admitcard_svc` | `query_svc`, `notification_svc`, `audit_svc` | Immediate revocation on photo change or centre cancel (`INV-08`) |
| `admitcard.run.progressed.v1` | `admitcard_svc` | `query_svc` | Live queue progress & ETA projection |
| `admitcard.run.completed.v1` | `admitcard_svc` | `query_svc`, `audit_svc` | Bulk card generation completed |
| `attendance.candidate.marked.v1` | `attendance_svc` | `scoring_svc`, `query_svc`, `audit_svc` | Verified centre PRESENT/ABSENT attendance mark |
| `attendance.centre-shift.closed.v1` | `attendance_svc` | `scoring_svc`, `merit_svc`, `query_svc` | Enables terminal normalisation gate (`D-09`) |
| `attendance.anomaly.sheet-for-absent.v1` | `attendance_svc` | `scanning_svc`, `audit_svc` | Flags scanned sheet matching absent attendance record |
| `scanning.batch.received.v1` | `scanning_svc` | `query_svc`, `audit_svc` | Hub manifest registered |
| `scanning.sheet.stored.v1` | `scanning_svc` | `audit_svc` | Verified sheet SHA-256 object stored in S3 |
| `scanning.sheet.read.v1` | `scanning_svc` | `scoring_svc`, `query_svc`, `audit_svc` | Machine-read 150-question bubbles + confidence |
| `scanning.sheet.needs-review.v1` | `scanning_svc` | `query_svc`, `audit_svc` | Low-confidence/unreadable sheet routed to human workbench |
| `scanning.sheet.quarantined.v1` | `scanning_svc` | `notification_svc`, `query_svc`, `audit_svc` | Corrupt file or D-18 serial conflict quarantined (`SC-16`) |
| `scanning.sheet.review-completed.v1` | `scanning_svc` | `scoring_svc`, `query_svc`, `audit_svc` | Reviewer ground-truth answers finalized |
| `answerkey.version.published.v1` | `answerkey_svc` | `scoring_svc`, `query_svc`, `audit_svc` | Provisional or final atomic 3-shift KeySet published |
| `answerkey.version.finalised.v1` | `answerkey_svc` | `scoring_svc`, `merit_svc`, `results_svc`, `audit_svc` | Immutable final key + diff manifest (`changedQuestions`, `droppedQuestions`) |
| `answerkey.objection.decided.v1` | `answerkey_svc` | `payments_svc`, `notification_svc`, `query_svc`, `audit_svc` | Triggers exact-once refund when `decision = UPHELD` |
| `scoring.sheet.scored.v1` | `scoring_svc` | `merit_svc`, `query_svc`, `audit_svc` | Sheet scored in quarter-marks with KeySet provenance (`INV-05`) |
| `scoring.sheet.withheld.v1` | `scoring_svc` | `query_svc`, `audit_svc` | Sheet held pending absent-attendance verification |
| `scoring.rescore.completed.v1` | `scoring_svc` | `merit_svc`, `query_svc`, `audit_svc` | Key revision chunk rescore completed |
| `scoring.completeness.reported.v1` | `scoring_svc` | `results_svc`, `merit_svc` | Terminal count vs pending review count (`D-09` gate) |
| `merit.normalisation.completed.v1` | `merit_svc` | `query_svc`, `audit_svc` | Per-shift mean/SD + overall mean/SD parameters persisted |
| `merit.ranklist.built.v1` | `merit_svc` | `results_svc`, `query_svc`, `audit_svc` | Sorted deterministic rank list with tie-break metrics |
| `merit.selection.decided.v1` | `merit_svc` | `department_svc`, `results_svc`, `query_svc`, `audit_svc` | Post selection allotment per candidate |
| `results.result-set.staged.v1` | `results_svc` | `query_svc`, `audit_svc` | Sharded gzipped result set pre-warmed under embargo (`publishAt`) |
| `results.result-set.published.v1` | `results_svc` | `notification_svc`, `query_svc`, `audit_svc` | Atomic release pointer activated at minute `T` |
| `results.revision.published.v1` | `results_svc` | `department_svc`, `notification_svc`, `query_svc`, `audit_svc` | Explained correction revision `r(N+1)` with previous hash link |
| `notification.delivery.state-changed.v1` | `notification_svc` | `query_svc`, `audit_svc` | Per-channel state transition (`SENDING` -> `SENT`/`DELIVERED`/`FAILED`) |
| `department.delivery.acknowledged.v1` | `department_svc` | `audit_svc` | Department confirmed signed webhook delivery sequence |
| `control.clock.changed.v1` | `control_svc` | `gateway_svc`, `query_svc`, `audit_svc` | Shared VirtualClock updated/frozen/advanced |
| `control.exam-config.published.v1` | `control_svc` | All services | Published cycle windows & fee configuration |

---

## 3. RabbitMQ Queue Topology, Retries & DLQ (`infra/rabbitmq/definitions.json`)

- **Exchanges:**
  - `parikshahub.events` (`topic`, durable): primary domain event distribution.
  - `parikshahub.retry` (`direct`, durable): tiered TTL retry parking exchange.
  - `parikshahub.dlx` (`direct`, durable): dead-letter routing exchange.
- **Work & Event Queues (Quorum queues with `max-length: 500000`, `overflow: reject-publish` back-pressure):**
  - Event queues: `registration.events`, `payments.events`, `allocation.events`, `admitcard.events`, `answerkey.events`, `scoring.events`, `merit.events`, `results.events`, `notification.events`, `department.events`, `query.projector` (`#`), `audit.ledger` (`#`).
  - Priority / Task queues: `admitcard.render.urgent` (photo changes / cancellations jump the line per `D-16`), `admitcard.render.bulk`, `scanning.omr`, `scoring.rescore`.
- **Retry & DLQ Rules (`@parikshahub/events` & `@parikshahub/queue`):**
  1. Transient consumer errors publish to `<queue>.retry.1` (`5s` TTL) -> `.retry.2` (`30s` TTL) -> `.retry.3` (`300s` TTL), each dead-lettering back to the primary queue.
  2. Poison messages (schema invalid or exhausted retries) route to `<queue>.dlq` with `x-death` + failure reason headers, preserving payloads for Sysops inspection & replay.

---

## 4. Department Webhook Signature Verification Guide

Every outbound notification delivered by `parikshahub_department_svc` is signed with the service's Ed25519 private key and includes these HTTP headers:

- `X-ParikshaHub-Key-Id`: key identifier matching an active key in `/.well-known/jwks.json` (exposed via `/api/public/auth/.well-known/jwks.json` or department service JWKS).
- `X-ParikshaHub-Delivery-Seq`: strictly monotonic per-department integer sequence (`1, 2, 3, ...`) so departments detect gaps and invoke catch-up `GET /api/dept/deliveries?afterSeq=<n>`.
- `X-ParikshaHub-Signature`: Base64url Ed25519 signature over the canonical string:
  ```text
  ${timestampIso}.${deliverySeq}.${sha256Hex(rawJsonBody)}
  ```
- `X-ParikshaHub-Timestamp`: ISO-8601 timestamp (`5m` replay window recommended).

### Node.js Reference Verifier

```ts
import { createHash, createPublicKey, verify } from 'node:crypto';

export function verifyDepartmentWebhook(params: {
  rawBody: string;
  signatureB64Url: string;
  timestampIso: string;
  deliverySeq: string;
  jwk: JsonWebKey;
}): boolean {
  const bodyHash = createHash('sha256').update(params.rawBody, 'utf8').digest('hex');
  const canonical = Buffer.from(
    `${params.timestampIso}.${params.deliverySeq}.${bodyHash}`,
    'utf8'
  );
  const publicKey = createPublicKey({ key: params.jwk, format: 'jwk' });
  const signature = Buffer.from(params.signatureB64Url, 'base64url');
  return verify(null, canonical, publicKey, signature);
}
```
