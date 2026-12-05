import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import { AuditService } from '../src/service.js';

describe('parikshahub_audit_svc (AUD-01..03)', () => {
  it('appends idempotently, verifies intact hash chain & Merkle seal, replays filtered NDJSON, and detects payload tampering', () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const audit = new AuditService({ clock });

    const e1 = buildEventEnvelope({
      type: 'control.clock.changed.v1',
      producer: 'control',
      aggregateId: 'clock',
      aggregateVersion: 1,
      correlationId: 'c1',
      clock,
      payload: { nowMs: clock.nowMs(), frozen: true, changedAt: clock.nowIso() }
    });
    const e2 = buildEventEnvelope({
      type: 'control.clock.changed.v1',
      producer: 'control',
      aggregateId: 'clock',
      aggregateVersion: 2,
      correlationId: 'c2',
      clock,
      payload: { nowMs: clock.nowMs() + 1000, frozen: false, changedAt: clock.nowIso() }
    });

    expect(audit.appendEvent(e1).appended).toBe(true);
    expect(audit.appendEvent(e1).appended).toBe(false); // duplicate event id ignored
    expect(audit.appendEvent(e2).appended).toBe(true);

    const verified = audit.verifyChain();
    expect(verified.ok).toBe(true);
    expect(verified.total).toBe(2);
    expect(verified.merkleRoot).toHaveLength(64);
    expect(audit.replay({ afterSeq: 1 })).toHaveLength(1);

    // Tamper first record payload -> chain breaks at seq 1
    audit._getInternalRecordsForTest()[0]!.envelope.payload.frozen = false;
    const afterTamper = audit.verifyChain();
    expect(afterTamper.ok).toBe(false);
    expect(afterTamper.brokenAtSeq).toBe(1);
  });
});
