import { gzipSync } from 'node:zlib';
import type { Redis } from 'ioredis';
import type { Clock } from '@parikshahub/clock';
import { GENESIS_HASH, computeHashChain, sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { BUCKETS, StorageKeys, type ObjectStorage } from '@parikshahub/storage';

export interface PublicationGateEvidence {
  finalKeyPublished: boolean;
  finalKeySetVersion: number;
  allSheetsScoredAtFinalKey: boolean;
  pendingReviewCount: number;
  unresolvedWithheldCount: number;
  attendanceClosed: boolean;
  normRunKeySetVersion: number;
  rankListBuilt: boolean;
}

export interface GateCheckReport {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
}

export interface ResultItemRecord {
  applicantId: string;
  rollNo: string;
  dob: string;
  rawMarks: string;
  normalisedMarks: string;
  rank: number;
  selectedPost: string | null;
}

export interface ResultRevisionRecord {
  id: string;
  examCycleId: string;
  revisionNumber: number;
  parentRevisionId: string | null;
  reason: string;
  contentHash: string;
  previousHash: string;
  status: 'STAGED' | 'PUBLISHED';
  publishAt: string;
  publishAtMs: number;
  publishedAt: string | null;
  items: ResultItemRecord[];
  shardObjectKeys: string[];
}

export interface ReleasePointerRecord {
  examCycleId: string;
  revisionId: string;
  revisionNumber: number;
  publishAtMs: number;
  publishAt: string;
  flippedAt: string;
}

export function evaluatePublicationGates(ev: PublicationGateEvidence): GateCheckReport {
  const checks = [
    { name: 'final_key_published', ok: ev.finalKeyPublished },
    { name: 'all_sheets_scored_at_final_key', ok: ev.allSheetsScoredAtFinalKey },
    {
      name: 'zero_pending_review',
      ok: ev.pendingReviewCount === 0,
      detail: `pending=${String(ev.pendingReviewCount)}`
    },
    {
      name: 'zero_unresolved_withheld',
      ok: ev.unresolvedWithheldCount === 0,
      detail: `withheld=${String(ev.unresolvedWithheldCount)}`
    },
    { name: 'attendance_closed', ok: ev.attendanceClosed },
    {
      name: 'norm_matches_final_key',
      ok: ev.finalKeyPublished && ev.normRunKeySetVersion === ev.finalKeySetVersion
    },
    { name: 'ranklist_built', ok: ev.rankListBuilt }
  ];
  return { ok: checks.every((c) => c.ok), checks };
}

export const RELEASE_POINTER_REDIS_PREFIX = 'res:release_pointer:';

export class ResultsService {
  private readonly revisionsById = new Map<string, ResultRevisionRecord>();
  private readonly releasePointers = new Map<string, ReleasePointerRecord>();
  private readonly shardCacheMem = new Map<string, Buffer>();
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      storage?: ObjectStorage;
      redisState?: Redis;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getRevision(id: string): ResultRevisionRecord {
    const r = this.revisionsById.get(id);
    if (!r) throw new HttpProblemError({ status: 404, title: 'Revision Not Found' });
    return r;
  }

  getReleasePointer(examCycleId: string): ReleasePointerRecord | undefined {
    return this.releasePointers.get(examCycleId);
  }

  async stageRevision(
    params: {
      examCycleId: string;
      reason: string;
      publishAtIso: string;
      gates: PublicationGateEvidence;
      items: ResultItemRecord[];
      affectedDepartmentIds?: string[];
    },
    correlationId: string
  ): Promise<ResultRevisionRecord> {
    const gateReport = evaluatePublicationGates(params.gates);
    if (!gateReport.ok) {
      throw new HttpProblemError({
        status: 409,
        title: 'Publication Gates Failed',
        detail: gateReport.checks
          .filter((c) => !c.ok)
          .map((c) => `${c.name}${c.detail ? `(${c.detail})` : ''}`)
          .join(', ')
      });
    }

    const existingForCycle = Array.from(this.revisionsById.values())
      .filter((r) => r.examCycleId === params.examCycleId)
      .sort((a, b) => b.revisionNumber - a.revisionNumber);

    const prev = existingForCycle[0];
    const revisionNumber = prev ? prev.revisionNumber + 1 : 1;
    const previousHash = prev ? prev.contentHash : GENESIS_HASH;

    const sortedItems = [...params.items].sort((a, b) =>
      a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0
    );
    const itemsCanonical = JSON.stringify(sortedItems);
    const contentHash = computeHashChain(previousHash, itemsCanonical);

    // Store compressed shards in S3/object storage (RES-03)
    const shardSize = 1000;
    const shardKeys: string[] = [];
    for (let i = 0, sIdx = 0; i < Math.max(1, sortedItems.length); i += shardSize, sIdx += 1) {
      const slice = sortedItems.slice(i, i + shardSize);
      const gz = gzipSync(Buffer.from(JSON.stringify(slice), 'utf8'));
      const key = StorageKeys.resultShard(params.examCycleId, revisionNumber, sIdx);
      if (this.options.storage) {
        await this.options.storage.putBuffer(BUCKETS.RESULTS, key, gz, 'application/gzip');
      } else {
        this.shardCacheMem.set(key, gz);
      }
      shardKeys.push(key);
    }

    const publishAtMs = Date.parse(params.publishAtIso);
    const rev: ResultRevisionRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      examCycleId: params.examCycleId,
      revisionNumber,
      parentRevisionId: prev?.id ?? null,
      reason: params.reason,
      contentHash,
      previousHash,
      status: 'STAGED',
      publishAt: params.publishAtIso,
      publishAtMs,
      publishedAt: null,
      items: sortedItems,
      shardObjectKeys: shardKeys
    };
    this.revisionsById.set(rev.id, rev);

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'results.result-set.staged.v1',
        producer: 'parikshahub_results_svc',
        aggregateId: rev.id,
        aggregateVersion: rev.revisionNumber,
        correlationId,
        clock: this.options.clock,
        payload: {
          revisionId: rev.id,
          examCycleId: rev.examCycleId,
          revisionNumber: rev.revisionNumber,
          contentHash: rev.contentHash,
          itemCount: rev.items.length,
          publishAt: rev.publishAt,
          stagedAt: this.options.clock.nowIso()
        }
      })
    );

    return rev;
  }

  /**
   * Scheduled publication worker tick using injected Clock (RES-04).
   * Flips a single release_pointer at or after publishAt and emits published event once.
   */
  async tickPublicationScheduler(
    correlationId = 'pub-scheduler',
    affectedDepartmentIds: string[] = []
  ): Promise<ResultRevisionRecord[]> {
    const nowMs = this.options.clock.nowMs();
    const publishedNow: ResultRevisionRecord[] = [];

    for (const rev of this.revisionsById.values()) {
      if (rev.status === 'STAGED' && nowMs >= rev.publishAtMs) {
        await this.flipReleasePointer(rev, correlationId, affectedDepartmentIds);
        publishedNow.push(rev);
      }
    }
    return publishedNow;
  }

  private async flipReleasePointer(
    rev: ResultRevisionRecord,
    correlationId: string,
    affectedDepartmentIds: string[]
  ): Promise<void> {
    if (rev.status === 'PUBLISHED') return;
    const nowIso = this.options.clock.nowIso();
    rev.status = 'PUBLISHED';
    rev.publishedAt = nowIso;

    const pointer: ReleasePointerRecord = {
      examCycleId: rev.examCycleId,
      revisionId: rev.id,
      revisionNumber: rev.revisionNumber,
      publishAtMs: rev.publishAtMs,
      publishAt: rev.publishAt,
      flippedAt: nowIso
    };
    this.releasePointers.set(rev.examCycleId, pointer);

    if (this.options.redisState) {
      await this.options.redisState.set(
        `${RELEASE_POINTER_REDIS_PREFIX}${rev.examCycleId}`,
        JSON.stringify(pointer)
      );
    }

    if (rev.revisionNumber === 1) {
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'results.result-set.published.v1',
          producer: 'parikshahub_results_svc',
          aggregateId: rev.id,
          aggregateVersion: rev.revisionNumber,
          correlationId,
          clock: this.options.clock,
          payload: {
            revisionId: rev.id,
            examCycleId: rev.examCycleId,
            revisionNumber: rev.revisionNumber,
            contentHash: rev.contentHash,
            publishAt: rev.publishAt,
            publishedAt: nowIso
          }
        })
      );
    } else if (rev.parentRevisionId) {
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'results.revision.published.v1',
          producer: 'parikshahub_results_svc',
          aggregateId: rev.id,
          aggregateVersion: rev.revisionNumber,
          correlationId,
          clock: this.options.clock,
          payload: {
            revisionId: rev.id,
            parentRevisionId: rev.parentRevisionId,
            examCycleId: rev.examCycleId,
            revisionNumber: rev.revisionNumber,
            reason: rev.reason,
            contentHash: rev.contentHash,
            previousHash: rev.previousHash,
            affectedDepartmentIds,
            publishedAt: nowIso
          }
        })
      );
    }
  }

  verifyRevisionHashChain(examCycleId: string): boolean {
    const revs = Array.from(this.revisionsById.values())
      .filter((r) => r.examCycleId === examCycleId)
      .sort((a, b) => a.revisionNumber - b.revisionNumber);

    let expectedPrev = GENESIS_HASH;
    for (const r of revs) {
      if (r.previousHash !== expectedPrev) return false;
      const expectedHash = computeHashChain(expectedPrev, JSON.stringify(r.items));
      if (r.contentHash !== expectedHash) return false;
      expectedPrev = r.contentHash;
    }
    return true;
  }

  hashDob(dob: string): string {
    return sha256Hex(dob.trim());
  }
}
