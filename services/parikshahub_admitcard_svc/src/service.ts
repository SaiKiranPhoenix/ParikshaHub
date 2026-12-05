import type { Clock } from '@parikshahub/clock';
import {
  buildJwks,
  generateEd25519KeyPair,
  sha256Hex,
  type Ed25519KeyPair
} from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { BUCKETS, StorageKeys, type ObjectStorage } from '@parikshahub/storage';
import { renderAdmitCardPdf } from './renderer.js';

export type CardStatus = 'PENDING' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN';

export interface CandidateCardInput {
  examCycleId: string;
  applicantId: string;
  rollNo: string;
  fullName: string;
  centreCode: string;
  centreName: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  seatNo: string;
  assignmentVersion: number;
  photoVersion: number;
  detailsVersion: number;
  templateVersion: number;
}

export interface AdmitCardRecord {
  id: string;
  examCycleId: string;
  applicantId: string;
  rollNo: string;
  version: number;
  status: CardStatus;
  inputsHash: string;
  objectKey: string;
  qrToken: string;
  issuedAt: string | null;
}

export interface RunPartition {
  id: string;
  runId: string;
  partitionIndex: number;
  candidates: CandidateCardInput[];
  status: 'PENDING' | 'LEASED' | 'DONE';
  leaseOwner: string | null;
  leaseExpiresAtMs: number | null;
  processedCount: number;
}

export interface GenerationRun {
  id: string;
  examCycleId: string;
  status: 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
  totalExpected: number;
  issuedCount: number;
  failedCount: number;
  createdAt: string;
  completedAt: string | null;
}

export function computeCardInputsHash(input: CandidateCardInput): string {
  return sha256Hex(
    `${input.examCycleId}:${input.applicantId}:${input.centreCode}:${input.shiftId}:${input.seatNo}:${String(input.assignmentVersion)}:${String(input.photoVersion)}:${String(input.detailsVersion)}:${String(input.templateVersion)}`
  );
}

export class AdmitCardService {
  private readonly cardsById = new Map<string, AdmitCardRecord>();
  private readonly cardByInputsKey = new Map<string, AdmitCardRecord>();
  private readonly runs = new Map<string, GenerationRun>();
  private readonly partitions = new Map<string, RunPartition>();
  private readonly objectStoreMem = new Map<string, Buffer>();
  private readonly emittedEvents: EventEnvelope[] = [];
  private readonly signingKey: Ed25519KeyPair;

  constructor(
    private readonly options: {
      clock: Clock;
      storage?: ObjectStorage;
    }
  ) {
    this.signingKey = generateEd25519KeyPair('admit-kid-1');
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getJwks() {
    return buildJwks([{ kid: this.signingKey.kid, publicKeyPem: this.signingKey.publicKeyPem }]);
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getStoredPdf(objectKey: string): Buffer | undefined {
    return this.objectStoreMem.get(objectKey);
  }

  getRun(runId: string): GenerationRun {
    const r = this.runs.get(runId);
    if (!r) throw new HttpProblemError({ status: 404, title: 'Run Not Found' });
    return r;
  }

  getIssuedCardForCandidate(applicantId: string, examCycleId: string): AdmitCardRecord | undefined {
    for (const c of this.cardsById.values()) {
      if (c.applicantId === applicantId && c.examCycleId === examCycleId && c.status === 'ISSUED') {
        return c;
      }
    }
    return undefined;
  }

  async issueSingleCard(
    input: CandidateCardInput,
    correlationId: string
  ): Promise<AdmitCardRecord> {
    const inputsHash = computeCardInputsHash(input);
    const idempKey = `${input.applicantId}:${inputsHash}`;
    const existing = this.cardByInputsKey.get(idempKey);
    if (existing && existing.status === 'ISSUED') {
      return existing;
    }

    // Supersede any previously ISSUED card for this candidate before issuing new version (ADM-11/12)
    let maxVersion = 0;
    for (const c of this.cardsById.values()) {
      if (c.applicantId === input.applicantId && c.examCycleId === input.examCycleId) {
        if (c.version > maxVersion) maxVersion = c.version;
        if (c.status === 'ISSUED') {
          c.status = 'SUPERSEDED';
          this.emittedEvents.push(
            buildEventEnvelope({
              type: 'admitcard.card.invalidated.v1',
              producer: 'parikshahub_admitcard_svc',
              aggregateId: c.id,
              aggregateVersion: 2,
              correlationId,
              clock: this.options.clock,
              payload: {
                cardId: c.id,
                applicantId: c.applicantId,
                examCycleId: c.examCycleId,
                version: c.version,
                status: 'SUPERSEDED',
                reason: 'inputs_changed',
                invalidatedAt: this.options.clock.nowIso()
              }
            })
          );
        }
      }
    }

    const cardId = newUuidV7(this.options.clock.nowMs());
    const version = maxVersion + 1;
    const objectKey = StorageKeys.admitCard(input.examCycleId, input.applicantId, inputsHash);

    const { pdfBuffer, qrToken } = await renderAdmitCardPdf({
      cardId,
      applicantId: input.applicantId,
      rollNo: input.rollNo,
      fullName: input.fullName,
      centreCode: input.centreCode,
      centreName: input.centreName,
      shiftId: input.shiftId,
      seatNo: input.seatNo,
      version,
      kid: this.signingKey.kid,
      privateKeyPem: this.signingKey.privateKeyPem
    });

    if (this.options.storage) {
      await this.options.storage.putBuffer(BUCKETS.CARDS, objectKey, pdfBuffer, 'application/pdf');
    } else {
      this.objectStoreMem.set(objectKey, pdfBuffer);
    }

    const issuedAt = this.options.clock.nowIso();
    const record: AdmitCardRecord = {
      id: cardId,
      examCycleId: input.examCycleId,
      applicantId: input.applicantId,
      rollNo: input.rollNo,
      version,
      status: 'ISSUED',
      inputsHash,
      objectKey,
      qrToken,
      issuedAt
    };

    this.cardsById.set(record.id, record);
    this.cardByInputsKey.set(idempKey, record);

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'admitcard.card.generated.v1',
        producer: 'parikshahub_admitcard_svc',
        aggregateId: record.id,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          cardId: record.id,
          applicantId: record.applicantId,
          examCycleId: record.examCycleId,
          rollNo: record.rollNo,
          version: record.version,
          inputsHash: record.inputsHash,
          objectKey: record.objectKey,
          qrToken: record.qrToken,
          centreCode: input.centreCode,
          shiftId: input.shiftId,
          seatNo: input.seatNo,
          issuedAt
        }
      })
    );

    return record;
  }

  startBulkRun(
    examCycleId: string,
    candidates: readonly CandidateCardInput[],
    chunkSize = 500
  ): { run: GenerationRun; partitions: RunPartition[] } {
    const runId = newUuidV7(this.options.clock.nowMs());
    const run: GenerationRun = {
      id: runId,
      examCycleId,
      status: 'RUNNING',
      totalExpected: candidates.length,
      issuedCount: 0,
      failedCount: 0,
      createdAt: this.options.clock.nowIso(),
      completedAt: null
    };
    this.runs.set(runId, run);

    const createdPartitions: RunPartition[] = [];
    for (let i = 0, pIdx = 0; i < candidates.length; i += chunkSize, pIdx += 1) {
      const slice = candidates.slice(i, i + chunkSize);
      const part: RunPartition = {
        id: newUuidV7(this.options.clock.nowMs()),
        runId,
        partitionIndex: pIdx,
        candidates: slice,
        status: 'PENDING',
        leaseOwner: null,
        leaseExpiresAtMs: null,
        processedCount: 0
      };
      this.partitions.set(part.id, part);
      createdPartitions.push(part);
    }

    return { run, partitions: createdPartitions };
  }

  claimNextPartition(runId: string, workerId: string, leaseMs = 30_000): RunPartition | null {
    const nowMs = this.options.clock.nowMs();
    for (const part of this.partitions.values()) {
      if (part.runId === runId && part.status === 'PENDING') {
        part.status = 'LEASED';
        part.leaseOwner = workerId;
        part.leaseExpiresAtMs = nowMs + leaseMs;
        return part;
      }
    }
    return null;
  }

  heartbeatPartition(partitionId: string, workerId: string, leaseMs = 30_000): void {
    const part = this.partitions.get(partitionId);
    if (!part || part.leaseOwner !== workerId || part.status !== 'LEASED') return;
    part.leaseExpiresAtMs = this.options.clock.nowMs() + leaseMs;
  }

  sweepExpiredLeases(runId: string): number {
    const nowMs = this.options.clock.nowMs();
    let requeued = 0;
    for (const part of this.partitions.values()) {
      if (
        part.runId === runId &&
        part.status === 'LEASED' &&
        part.leaseExpiresAtMs !== null &&
        nowMs >= part.leaseExpiresAtMs
      ) {
        part.status = 'PENDING';
        part.leaseOwner = null;
        part.leaseExpiresAtMs = null;
        requeued += 1;
      }
    }
    return requeued;
  }

  async processPartition(
    partitionId: string,
    workerId: string,
    correlationId: string,
    options: { crashAfterItems?: number } = {}
  ): Promise<{ completed: boolean; processedInCall: number }> {
    const part = this.partitions.get(partitionId);
    if (!part) throw new HttpProblemError({ status: 404, title: 'Partition Not Found' });
    if (part.status === 'DONE') return { completed: true, processedInCall: 0 };
    if (part.leaseOwner !== workerId) {
      throw new HttpProblemError({ status: 409, title: 'Lease Lost' });
    }

    let processed = 0;
    for (const cand of part.candidates) {
      if (options.crashAfterItems !== undefined && processed >= options.crashAfterItems) {
        // Simulate worker crash mid-partition (lease NOT released, ack NOT sent)
        return { completed: false, processedInCall: processed };
      }
      await this.issueSingleCard(cand, correlationId);
      processed += 1;
      part.processedCount = Math.max(part.processedCount, processed);
    }

    part.status = 'DONE';
    part.leaseOwner = null;
    part.leaseExpiresAtMs = null;
    this.tryFinalizeRun(part.runId, correlationId);
    return { completed: true, processedInCall: processed };
  }

  private tryFinalizeRun(runId: string, correlationId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.status === 'COMPLETED') return;

    const runParts = Array.from(this.partitions.values()).filter((p) => p.runId === runId);
    if (runParts.some((p) => p.status !== 'DONE')) return;

    // Completeness check: issued count === expected with zero duplicates
    const uniqueIssuedApplicants = new Set<string>();
    for (const c of this.cardsById.values()) {
      if (c.examCycleId === run.examCycleId && c.status === 'ISSUED') {
        uniqueIssuedApplicants.add(c.applicantId);
      }
    }
    run.issuedCount = uniqueIssuedApplicants.size;
    if (run.issuedCount < run.totalExpected) return;

    run.status = 'COMPLETED';
    run.completedAt = this.options.clock.nowIso();
    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'admitcard.run.completed.v1',
        producer: 'parikshahub_admitcard_svc',
        aggregateId: run.id,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          runId: run.id,
          examCycleId: run.examCycleId,
          totalIssued: run.issuedCount,
          completedAt: run.completedAt
        }
      })
    );
  }

  checkInvariants() {
    const issuedPerApplicant = new Map<string, number>();
    let missingObject = false;
    for (const c of this.cardsById.values()) {
      if (c.status === 'ISSUED') {
        const k = `${c.examCycleId}:${c.applicantId}`;
        issuedPerApplicant.set(k, (issuedPerApplicant.get(k) ?? 0) + 1);
        if (!this.options.storage && !this.objectStoreMem.has(c.objectKey)) {
          missingObject = true;
        }
      }
    }
    const duplicateIssued = Array.from(issuedPerApplicant.values()).some((n) => n > 1);
    return {
      ok: !duplicateIssued && !missingObject,
      checks: [
        { name: 'at_most_one_issued_per_candidate', ok: !duplicateIssued },
        { name: 'every_issued_card_has_pdf_object', ok: !missingObject }
      ]
    };
  }
}
