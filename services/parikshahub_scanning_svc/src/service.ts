import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import type { CandidateAnswer } from '@parikshahub/marks';
import { BUCKETS, StorageKeys, type ObjectStorage } from '@parikshahub/storage';

export interface ManifestItem {
  sheetSerial: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  centreId: string;
  applicantId: string;
  rollNo: string;
  sha256: string;
  sizeBytes: number;
}

export interface BatchRecord {
  id: string;
  hubId: string;
  batchId: string;
  examCycleId: string;
  items: ManifestItem[];
  status: 'OPEN' | 'COMMITTED';
  committedAt: string | null;
  storedCount: number;
  dedupedCount: number;
  conflictCount: number;
}

export interface UploadSession {
  id: string;
  batchId: string;
  sheetSerial: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  examCycleId: string;
  expectedSha256: string;
  expectedSizeBytes: number;
  chunks: Buffer[];
  receivedOffset: number;
  completed: boolean;
  objectKey: string | null;
}

export interface StoredSheetRecord {
  id: string;
  batchId: string;
  hubId: string;
  examCycleId: string;
  sheetSerial: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  centreId: string;
  applicantId: string;
  rollNo: string;
  sha256: string;
  objectKey: string;
  status: 'STORED' | 'READ' | 'NEEDS_REVIEW' | 'QUARANTINED';
  answersVersion: number;
  answers: CandidateAnswer[] | null;
  storedAt: string;
}

export interface ReviewTaskRecord {
  id: string;
  sheetId: string;
  examCycleId: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  reason: string;
  status: 'OPEN' | 'CLAIMED' | 'COMPLETED';
  machineGuess?: CandidateAnswer[];
}

export class ScanningService {
  private readonly batchesByHubBatch = new Map<string, BatchRecord>();
  private readonly batchesById = new Map<string, BatchRecord>();
  private readonly uploadSessions = new Map<string, UploadSession>();
  private readonly sessionByBatchSerial = new Map<string, UploadSession>();
  private readonly sheetsBySerial = new Map<string, StoredSheetRecord>();
  private readonly sheetsById = new Map<string, StoredSheetRecord>();
  private readonly sheetsBySha = new Map<string, StoredSheetRecord>();
  private readonly reviewTasks = new Map<string, ReviewTaskRecord>();
  private readonly quarantineIds = new Set<string>();
  private readonly objectStoreMem = new Map<string, Buffer>();
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      storage?: ObjectStorage;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getSheetBySerial(serial: string): StoredSheetRecord | undefined {
    return this.sheetsBySerial.get(serial);
  }

  getAllSheets(): StoredSheetRecord[] {
    return Array.from(this.sheetsBySerial.values());
  }

  getReviewTasks(): ReviewTaskRecord[] {
    return Array.from(this.reviewTasks.values());
  }

  createOrGetBatch(params: {
    hubId: string;
    batchId: string;
    examCycleId: string;
    items: ManifestItem[];
  }): BatchRecord {
    const key = `${params.hubId}:${params.batchId}`;
    const existing = this.batchesByHubBatch.get(key);
    if (existing) {
      return existing;
    }

    const batch: BatchRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      hubId: params.hubId,
      batchId: params.batchId,
      examCycleId: params.examCycleId,
      items: params.items,
      status: 'OPEN',
      committedAt: null,
      storedCount: 0,
      dedupedCount: 0,
      conflictCount: 0
    };
    this.batchesByHubBatch.set(key, batch);
    this.batchesById.set(batch.batchId, batch);
    return batch;
  }

  initUploadSession(params: { batchId: string; sheetSerial: string }): UploadSession {
    const batch = this.batchesById.get(params.batchId);
    if (!batch) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });

    const item = batch.items.find((i) => i.sheetSerial === params.sheetSerial);
    if (!item) {
      throw new HttpProblemError({
        status: 404,
        title: 'Sheet Not In Batch Manifest'
      });
    }

    const key = `${params.batchId}:${params.sheetSerial}`;
    const existing = this.sessionByBatchSerial.get(key);
    if (existing) return existing;

    const session: UploadSession = {
      id: newUuidV7(this.options.clock.nowMs()),
      batchId: params.batchId,
      sheetSerial: params.sheetSerial,
      shiftId: item.shiftId,
      examCycleId: batch.examCycleId,
      expectedSha256: item.sha256,
      expectedSizeBytes: item.sizeBytes,
      chunks: [],
      receivedOffset: 0,
      completed: false,
      objectKey: null
    };
    this.uploadSessions.set(session.id, session);
    this.sessionByBatchSerial.set(key, session);
    return session;
  }

  getUploadSession(sessionId: string): UploadSession {
    const s = this.uploadSessions.get(sessionId);
    if (!s) throw new HttpProblemError({ status: 404, title: 'Upload Session Not Found' });
    return s;
  }

  async appendUploadChunk(
    sessionId: string,
    offset: number,
    chunk: Buffer
  ): Promise<UploadSession> {
    const session = this.getUploadSession(sessionId);
    if (session.completed) return session;

    if (offset !== session.receivedOffset) {
      throw new HttpProblemError({
        status: 409,
        title: 'Upload Offset Mismatch',
        detail: `Expected offset ${String(session.receivedOffset)}, got ${String(offset)}`
      });
    }
    if (session.receivedOffset + chunk.byteLength > session.expectedSizeBytes) {
      throw new HttpProblemError({
        status: 400,
        title: 'Upload Exceeds Declared Size'
      });
    }

    session.chunks.push(chunk);
    session.receivedOffset += chunk.byteLength;

    if (session.receivedOffset === session.expectedSizeBytes) {
      const fullBuffer = Buffer.concat(session.chunks);
      const actualHash = sha256Hex(fullBuffer);
      if (actualHash !== session.expectedSha256) {
        // Reset corrupt upload so hub can retry cleanly
        session.chunks = [];
        session.receivedOffset = 0;
        throw new HttpProblemError({
          status: 422,
          title: 'Checksum Mismatch',
          detail: `Expected sha256 ${session.expectedSha256}, got ${actualHash}`
        });
      }

      const objectKey = StorageKeys.sheet(session.examCycleId, session.shiftId, actualHash);
      if (this.options.storage) {
        await this.options.storage.putBuffer(
          BUCKETS.SHEETS,
          objectKey,
          fullBuffer,
          'application/octet-stream'
        );
      } else {
        this.objectStoreMem.set(objectKey, fullBuffer);
      }
      session.objectKey = objectKey;
      session.completed = true;
    }

    return session;
  }

  async commitBatch(
    hubId: string,
    batchId: string,
    correlationId: string
  ): Promise<BatchRecord> {
    const batch = this.batchesByHubBatch.get(`${hubId}:${batchId}`);
    if (!batch) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });
    if (batch.status === 'COMMITTED') {
      return batch;
    }

    // Verify all manifest items are uploaded & completed
    const missingItems: string[] = [];
    for (const item of batch.items) {
      const session = this.sessionByBatchSerial.get(`${batchId}:${item.sheetSerial}`);
      if (!session?.completed || !session.objectKey) {
        missingItems.push(item.sheetSerial);
      }
    }
    if (missingItems.length > 0) {
      throw new HttpProblemError({
        status: 409,
        title: 'Incomplete Batch Commit',
        detail: `Missing or incomplete manifest items: ${missingItems.join(', ')}`
      });
    }

    batch.status = 'COMMITTED';
    batch.committedAt = this.options.clock.nowIso();

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'scanning.batch.received.v1',
        producer: 'parikshahub_scanning_svc',
        aggregateId: batch.batchId,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          batchId: batch.batchId,
          hubId: batch.hubId,
          examCycleId: batch.examCycleId,
          itemCount: batch.items.length,
          committedAt: batch.committedAt
        }
      })
    );

    // Apply D-18 sheet identity rule and emit scanning.sheet.stored.v1 once per unique sheet
    for (const item of batch.items) {
      const session = this.sessionByBatchSerial.get(`${batchId}:${item.sheetSerial}`);
      if (!session?.objectKey) continue;

      const existingBySerial = this.sheetsBySerial.get(item.sheetSerial);
      if (existingBySerial) {
        if (existingBySerial.sha256 === item.sha256) {
          // Same serial + same hash -> no-op
          batch.dedupedCount += 1;
          continue;
        }
        // D-18: Same serial + different hash -> keep first, flag conflict for review, never overwrite
        batch.conflictCount += 1;
        this.reviewTasks.set(newUuidV7(this.options.clock.nowMs()), {
          id: newUuidV7(this.options.clock.nowMs()),
          sheetId: existingBySerial.id,
          examCycleId: batch.examCycleId,
          shiftId: item.shiftId,
          reason: `SERIAL_HASH_CONFLICT:${item.sha256}`,
          status: 'OPEN'
        });
        continue;
      }

      // Also dedupe identical image content uploaded under a new batch/serial (SCN-05)
      if (this.sheetsBySha.has(item.sha256)) {
        batch.dedupedCount += 1;
        continue;
      }

      const sheet: StoredSheetRecord = {
        id: newUuidV7(this.options.clock.nowMs()),
        batchId: batch.batchId,
        hubId: batch.hubId,
        examCycleId: batch.examCycleId,
        sheetSerial: item.sheetSerial,
        shiftId: item.shiftId,
        centreId: item.centreId,
        applicantId: item.applicantId,
        rollNo: item.rollNo,
        sha256: item.sha256,
        objectKey: session.objectKey,
        status: 'STORED',
        answersVersion: 0,
        answers: null,
        storedAt: this.options.clock.nowIso()
      };

      this.sheetsBySerial.set(sheet.sheetSerial, sheet);
      this.sheetsById.set(sheet.id, sheet);
      this.sheetsBySha.set(sheet.sha256, sheet);
      batch.storedCount += 1;

      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'scanning.sheet.stored.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: sheet.id,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            sheetId: sheet.id,
            batchId: sheet.batchId,
            hubId: sheet.hubId,
            examCycleId: sheet.examCycleId,
            sheetSerial: sheet.sheetSerial,
            shiftId: sheet.shiftId,
            centreId: sheet.centreId,
            applicantId: sheet.applicantId,
            rollNo: sheet.rollNo,
            objectKey: sheet.objectKey,
            sha256: sheet.sha256,
            storedAt: sheet.storedAt
          }
        })
      );

      // Process OMR read immediately
      await this.processSheetOmr(sheet.id, correlationId);
    }

    return batch;
  }

  async processSheetOmr(sheetId: string, correlationId: string): Promise<StoredSheetRecord> {
    const sheet = this.sheetsById.get(sheetId);
    if (!sheet) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });
    if (sheet.status !== 'STORED') return sheet;

    const rawBuffer = this.options.storage
      ? await this.options.storage.getBuffer(BUCKETS.SHEETS, sheet.objectKey)
      : this.objectStoreMem.get(sheet.objectKey);

    if (!rawBuffer) {
      throw new HttpProblemError({ status: 500, title: 'Sheet Object Missing' });
    }

    let parsed: {
      magic?: string;
      unreadable?: boolean;
      confidence?: number;
      answers?: CandidateAnswer[];
    };
    try {
      parsed = JSON.parse(rawBuffer.toString('utf8')) as typeof parsed;
    } catch {
      parsed = {};
    }

    if (parsed.magic !== 'OMR1' || !Array.isArray(parsed.answers) || parsed.answers.length !== 150) {
      // Corrupt image -> quarantine immediately without retry loop (SC-16)
      sheet.status = 'QUARANTINED';
      this.quarantineIds.add(sheet.id);
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'scanning.sheet.quarantined.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: sheet.id,
          aggregateVersion: 2,
          correlationId,
          clock: this.options.clock,
          payload: {
            sheetId: sheet.id,
            batchId: sheet.batchId,
            hubId: sheet.hubId,
            examCycleId: sheet.examCycleId,
            sheetSerial: sheet.sheetSerial,
            reason: 'CORRUPT_OMR_IMAGE',
            quarantinedAt: this.options.clock.nowIso()
          }
        })
      );
      return sheet;
    }

    const confidence = parsed.confidence ?? 0.99;
    if (parsed.unreadable || confidence < 0.7) {
      sheet.status = 'NEEDS_REVIEW';
      const taskId = newUuidV7(this.options.clock.nowMs());
      this.reviewTasks.set(taskId, {
        id: taskId,
        sheetId: sheet.id,
        examCycleId: sheet.examCycleId,
        shiftId: sheet.shiftId,
        reason: 'LOW_OMR_CONFIDENCE',
        status: 'OPEN',
        machineGuess: parsed.answers
      });
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'scanning.sheet.needs-review.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: sheet.id,
          aggregateVersion: 2,
          correlationId,
          clock: this.options.clock,
          payload: {
            sheetId: sheet.id,
            examCycleId: sheet.examCycleId,
            sheetSerial: sheet.sheetSerial,
            shiftId: sheet.shiftId,
            reason: 'LOW_OMR_CONFIDENCE',
            objectKey: sheet.objectKey,
            machineGuess: parsed.answers
          }
        })
      );
      return sheet;
    }

    sheet.status = 'READ';
    sheet.answersVersion = 1;
    sheet.answers = parsed.answers;

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'scanning.sheet.read.v1',
        producer: 'parikshahub_scanning_svc',
        aggregateId: sheet.id,
        aggregateVersion: 2,
        correlationId,
        clock: this.options.clock,
        payload: {
          sheetId: sheet.id,
          examCycleId: sheet.examCycleId,
          sheetSerial: sheet.sheetSerial,
          shiftId: sheet.shiftId,
          applicantId: sheet.applicantId,
          rollNo: sheet.rollNo,
          objectKey: sheet.objectKey,
          sha256: sheet.sha256,
          answersVersion: sheet.answersVersion,
          answers: sheet.answers,
          sheetConfidence: confidence,
          readAt: this.options.clock.nowIso()
        }
      })
    );
    return sheet;
  }

  checkInvariants() {
    const serials = new Set<string>();
    let duplicateSerial = false;
    for (const s of this.sheetsById.values()) {
      if (serials.has(s.sheetSerial)) duplicateSerial = true;
      serials.add(s.sheetSerial);
    }
    return {
      ok: !duplicateSerial,
      checks: [{ name: 'unique_sheet_serial', ok: !duplicateSerial }]
    };
  }
}
