import type { Clock } from '@parikshahub/clock';
import { GENESIS_HASH, computeHashChain, sha256Hex } from '@parikshahub/crypto';
import type { EventEnvelope } from '@parikshahub/events';

export interface AuditLogRecord {
  globalSeq: number;
  envelope: EventEnvelope;
  prevHash: string;
  hash: string;
}

export class AuditService {
  private readonly records: AuditLogRecord[] = [];
  private readonly seenEventIds = new Set<string>();

  constructor(private readonly options: { clock: Clock }) {}

  getClock(): Clock {
    return this.options.clock;
  }

  private canonicalJson(envelope: EventEnvelope): string {
    return JSON.stringify({
      id: envelope.id,
      type: envelope.type,
      version: envelope.version,
      occurredAt: envelope.occurredAt,
      producer: envelope.producer,
      aggregateId: envelope.aggregateId,
      aggregateVersion: envelope.aggregateVersion,
      correlationId: envelope.correlationId,
      payload: envelope.payload
    });
  }

  /**
   * Idempotent append with cryptographic hash-chain (AUD-01, AUD-02).
   */
  appendEvent(envelope: EventEnvelope): { appended: boolean; record: AuditLogRecord } {
    if (this.seenEventIds.has(envelope.id)) {
      const existing = this.records.find((r) => r.envelope.id === envelope.id);
      if (existing) return { appended: false, record: existing };
    }

    const prevHash = this.records[this.records.length - 1]?.hash ?? GENESIS_HASH;
    const hash = computeHashChain(prevHash, this.canonicalJson(envelope));
    const rec: AuditLogRecord = {
      globalSeq: this.records.length + 1,
      envelope: structuredClone(envelope),
      prevHash,
      hash
    };
    this.records.push(rec);
    this.seenEventIds.add(envelope.id);
    return { appended: true, record: rec };
  }

  /**
   * Verifies every hash link and optional tamper attempt.
   */
  verifyChain(): { ok: boolean; total: number; brokenAtSeq: number | null; merkleRoot: string } {
    let expectedPrev = GENESIS_HASH;
    for (const rec of this.records) {
      if (rec.prevHash !== expectedPrev) {
        return { ok: false, total: this.records.length, brokenAtSeq: rec.globalSeq, merkleRoot: '' };
      }
      const recomputed = computeHashChain(rec.prevHash, this.canonicalJson(rec.envelope));
      if (recomputed !== rec.hash) {
        return { ok: false, total: this.records.length, brokenAtSeq: rec.globalSeq, merkleRoot: '' };
      }
      expectedPrev = rec.hash;
    }
    const merkleRoot =
      this.records.length === 0
        ? GENESIS_HASH
        : sha256Hex(this.records.map((r) => r.hash).join(':'));
    return { ok: true, total: this.records.length, brokenAtSeq: null, merkleRoot };
  }

  replay(filter: { afterSeq?: number; typePrefix?: string; aggregateId?: string; limit?: number } = {}): AuditLogRecord[] {
    const afterSeq = filter.afterSeq ?? 0;
    const limit = filter.limit ?? 500;
    return this.records
      .filter((r) => r.globalSeq > afterSeq)
      .filter((r) => (!filter.typePrefix ? true : r.envelope.type.startsWith(filter.typePrefix)))
      .filter((r) => (!filter.aggregateId ? true : r.envelope.aggregateId === filter.aggregateId))
      .slice(0, limit);
  }

  /** Test hook only for tamper simulation */
  _getInternalRecordsForTest(): AuditLogRecord[] {
    return this.records;
  }
}
