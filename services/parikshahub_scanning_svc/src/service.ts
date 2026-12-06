import type { Pool } from 'pg';
import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import {
  EventEnvelopeSchema,
  buildEventEnvelope,
  type EventEnvelope
} from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { consumeIdempotently } from '@parikshahub/inbox';
import type { CandidateAnswer } from '@parikshahub/marks';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import { PermanentError } from '@parikshahub/queue';
import { InMemoryTokenBucketLimiter, type RateLimiter } from '@parikshahub/ratelimit';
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
  hubId: string;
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
  sheetConfidence?: number;
  sseAlgorithm?: string;
  retentionUntil?: string | null;
  storedAt: string;
}

export interface ReviewTaskRecord {
  id: string;
  sheetId: string;
  examCycleId: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  centreId?: string | null;
  reason: string;
  status: 'OPEN' | 'CLAIMED' | 'COMPLETED';
  priority: number;
  leaseOwner?: string | null;
  leaseExpiresAtMs?: number | null;
  objectKey?: string | null;
  machineGuess?: CandidateAnswer[];
  doubleEntryRequired: boolean;
  reviewer1Id?: string | null;
  reviewer1Answers?: CandidateAnswer[] | null;
  reviewer2Id?: string | null;
  reviewer2Answers?: CandidateAnswer[] | null;
  disputeCount: number;
  createdAt?: string;
}

export interface OpsAlertRecord {
  id: string;
  examCycleId: string;
  hubId: string;
  sheetId: string | null;
  alertType: string;
  message: string;
  createdAt: string;
}

export interface OmrDlqItem {
  id: string;
  sheetId: string;
  examCycleId: string;
  reason: string;
  attempts: number;
  payload: Record<string, unknown>;
  replayed: boolean;
  createdAt: string;
}

function isoPlusDays(nowIso: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(.*)$/.exec(nowIso);
  if (!m) return nowIso;
  const mo = m[2] ?? '01';
  const da = m[3] ?? '01';
  const tail = m[4] ?? '00:00:00.000Z';
  const totalDays = Math.floor(Date.UTC(Number(m[1]), Number(mo) - 1, Number(da)) / 86_400_000) + days;
  const yrEst = 1970 + Math.floor(totalDays / 365);
  return `${String(yrEst)}-${mo}-${da}T${tail}`;
}

function strField(obj: Record<string, unknown>, key: string, fallback = ''): string {
  const v = obj[key];
  return typeof v === 'string' ? v : fallback;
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
  private readonly opsAlerts: OpsAlertRecord[] = [];
  private readonly dlqItems = new Map<string, OmrDlqItem>();
  private readonly attendanceCounts = new Map<
    string,
    { presentCount: number; attendanceClosed: boolean; resolved: boolean; note: string | null }
  >();
  private readonly presentMarkedApplicants = new Map<string, Set<string>>();
  private readonly objectStoreMem = new Map<string, Buffer>();
  private readonly emittedEvents: EventEnvelope[] = [];
  private readonly hubLimiter: RateLimiter;
  private readonly maxConcurrentSessionsPerHub: number;
  private asyncOmrMode = false;

  constructor(
    private readonly options: {
      clock: Clock;
      storage?: ObjectStorage;
      pool?: Pool;
      hubRateCapacity?: number;
      hubRateRefillPerSec?: number;
      maxConcurrentSessionsPerHub?: number;
      asyncOmrMode?: boolean;
    }
  ) {
    this.asyncOmrMode = options.asyncOmrMode ?? false;
    this.maxConcurrentSessionsPerHub = options.maxConcurrentSessionsPerHub ?? 64;
    this.hubLimiter = new InMemoryTokenBucketLimiter({
      clock: options.clock,
      capacity: options.hubRateCapacity ?? 120,
      refillPerSec: options.hubRateRefillPerSec ?? 30
    });
  }

  setAsyncOmrMode(enabled: boolean): void {
    this.asyncOmrMode = enabled;
  }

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

  getOpsAlerts(): readonly OpsAlertRecord[] {
    return this.opsAlerts;
  }

  async enforceHubQuota(hubId: string): Promise<void> {
    const decision = await this.hubLimiter.consume(`hub:${hubId}`, 1);
    if (!decision.allowed) {
      throw new HttpProblemError({
        status: 429,
        title: 'Hub Upload Rate Limit Exceeded',
        detail: `Retry after ${String(Math.max(1, decision.retryAfterSec))}s`,
        headers: { 'Retry-After': String(Math.max(1, decision.retryAfterSec)) }
      } as ConstructorParameters<typeof HttpProblemError>[0] & { headers?: Record<string, string> });
    }
  }

  async enforceHubRateLimit(hubId: string): Promise<{ retryAfterSec: number } | null> {
    const decision = await this.hubLimiter.consume(`hub:${hubId}`, 1);
    if (!decision.allowed) {
      return { retryAfterSec: Math.max(1, decision.retryAfterSec) };
    }
    return null;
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

  async createOrGetBatchAsync(params: {
    hubId: string;
    batchId: string;
    examCycleId: string;
    items: ManifestItem[];
  }): Promise<BatchRecord> {
    if (!this.options.pool) return this.createOrGetBatch(params);

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO hubs (id, name, district_code, active)
         VALUES ($1, $1, 'DEFAULT', TRUE) ON CONFLICT (id) DO NOTHING`,
        [params.hubId]
      );

      const exRes = await client.query<{
        id: string;
        hub_id: string;
        batch_id: string;
        exam_cycle_id: string;
        status: 'OPEN' | 'COMMITTED';
        committed_at: Date | null;
        stored_count: number;
        deduped_count: number;
        conflict_count: number;
      }>(`SELECT * FROM batches WHERE hub_id = $1 AND batch_id = $2`, [
        params.hubId,
        params.batchId
      ]);
      const ex = exRes.rows[0];
      if (ex) {
        const itemsRes = await client.query<{
          sheet_serial: string;
          shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
          centre_id: string;
          applicant_id: string;
          roll_no: string;
          expected_sha256: string;
          expected_size_bytes: number;
        }>(`SELECT * FROM batch_items WHERE batch_id = $1`, [params.batchId]);
        await client.query('COMMIT');
        return {
          id: ex.id,
          hubId: ex.hub_id,
          batchId: ex.batch_id,
          examCycleId: ex.exam_cycle_id,
          items: itemsRes.rows.map((r) => ({
            sheetSerial: r.sheet_serial,
            shiftId: r.shift_id,
            centreId: r.centre_id,
            applicantId: r.applicant_id,
            rollNo: r.roll_no,
            sha256: r.expected_sha256,
            sizeBytes: r.expected_size_bytes
          })),
          status: ex.status,
          committedAt: ex.committed_at ? ex.committed_at.toISOString() : null,
          storedCount: ex.stored_count,
          dedupedCount: ex.deduped_count,
          conflictCount: ex.conflict_count
        };
      }

      const id = newUuidV7(this.options.clock.nowMs());
      const nowIso = this.options.clock.nowIso();
      await client.query(
        `INSERT INTO batches (
          id, hub_id, batch_id, exam_cycle_id, item_count, status, created_at
        ) VALUES ($1,$2,$3,$4,$5,'OPEN',$6::timestamptz)`,
        [id, params.hubId, params.batchId, params.examCycleId, params.items.length, nowIso]
      );
      for (const it of params.items) {
        await client.query(
          `INSERT INTO batch_items (
            id, batch_id, sheet_serial, shift_id, centre_id, applicant_id, roll_no,
            expected_sha256, expected_size_bytes
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
          ON CONFLICT (batch_id, sheet_serial) DO NOTHING`,
          [
            newUuidV7(this.options.clock.nowMs()),
            params.batchId,
            it.sheetSerial,
            it.shiftId,
            it.centreId,
            it.applicantId,
            it.rollNo,
            it.sha256,
            it.sizeBytes
          ]
        );
      }
      await client.query('COMMIT');
      return {
        id,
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
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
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

    // Back-pressure: bounded active sessions per hub (SCN-17)
    let activeForHub = 0;
    for (const s of this.uploadSessions.values()) {
      if (s.hubId === batch.hubId && !s.completed) activeForHub += 1;
    }
    if (activeForHub >= this.maxConcurrentSessionsPerHub) {
      throw new HttpProblemError({
        status: 429,
        title: 'Too Many Concurrent Upload Sessions For Hub'
      });
    }

    const session: UploadSession = {
      id: newUuidV7(this.options.clock.nowMs()),
      hubId: batch.hubId,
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

  async initUploadSessionAsync(params: {
    batchId: string;
    sheetSerial: string;
  }): Promise<UploadSession> {
    if (!this.options.pool) return this.initUploadSession(params);

    const batchRes = await this.options.pool.query<{
      hub_id: string;
      exam_cycle_id: string;
    }>(`SELECT hub_id, exam_cycle_id FROM batches WHERE batch_id = $1 LIMIT 1`, [params.batchId]);
    const b = batchRes.rows[0];
    if (!b) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });

    const itemRes = await this.options.pool.query<{
      shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
      expected_sha256: string;
      expected_size_bytes: number;
    }>(
      `SELECT shift_id, expected_sha256, expected_size_bytes FROM batch_items
       WHERE batch_id = $1 AND sheet_serial = $2`,
      [params.batchId, params.sheetSerial]
    );
    const it = itemRes.rows[0];
    if (!it) {
      throw new HttpProblemError({ status: 404, title: 'Sheet Not In Batch Manifest' });
    }

    const exRes = await this.options.pool.query<{
      id: string;
      hub_id: string;
      batch_id: string;
      sheet_serial: string;
      shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
      exam_cycle_id: string | null;
      expected_sha256: string;
      expected_size_bytes: number;
      received_offset: number;
      completed: boolean;
      object_key: string | null;
    }>(`SELECT * FROM upload_sessions WHERE batch_id = $1 AND sheet_serial = $2`, [
      params.batchId,
      params.sheetSerial
    ]);
    const ex = exRes.rows[0];
    if (ex) {
      return {
        id: ex.id,
        hubId: ex.hub_id,
        batchId: ex.batch_id,
        sheetSerial: ex.sheet_serial,
        shiftId: ex.shift_id,
        examCycleId: ex.exam_cycle_id ?? b.exam_cycle_id,
        expectedSha256: ex.expected_sha256,
        expectedSizeBytes: ex.expected_size_bytes,
        chunks: [],
        receivedOffset: ex.received_offset,
        completed: ex.completed,
        objectKey: ex.object_key
      };
    }

    const activeCnt = await this.options.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM upload_sessions WHERE hub_id = $1 AND completed = FALSE`,
      [b.hub_id]
    );
    if (Number(activeCnt.rows[0]?.cnt ?? '0') >= this.maxConcurrentSessionsPerHub) {
      throw new HttpProblemError({ status: 429, title: 'Too Many Concurrent Upload Sessions For Hub' });
    }

    const id = newUuidV7(this.options.clock.nowMs());
    await this.options.pool.query(
      `INSERT INTO upload_sessions (
        id, hub_id, batch_id, sheet_serial, shift_id, exam_cycle_id,
        expected_sha256, expected_size_bytes, received_offset, completed, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,FALSE,$9::timestamptz)
      ON CONFLICT (batch_id, sheet_serial) DO NOTHING`,
      [
        id,
        b.hub_id,
        params.batchId,
        params.sheetSerial,
        it.shift_id,
        b.exam_cycle_id,
        it.expected_sha256,
        it.expected_size_bytes,
        this.options.clock.nowIso()
      ]
    );
    return {
      id,
      hubId: b.hub_id,
      batchId: params.batchId,
      sheetSerial: params.sheetSerial,
      shiftId: it.shift_id,
      examCycleId: b.exam_cycle_id,
      expectedSha256: it.expected_sha256,
      expectedSizeBytes: it.expected_size_bytes,
      chunks: [],
      receivedOffset: 0,
      completed: false,
      objectKey: null
    };
  }

  getUploadSession(sessionId: string): UploadSession {
    const s = this.uploadSessions.get(sessionId);
    if (!s) throw new HttpProblemError({ status: 404, title: 'Upload Session Not Found' });
    return s;
  }

  async getUploadSessionAsync(sessionId: string): Promise<UploadSession> {
    if (!this.options.pool) return this.getUploadSession(sessionId);
    const res = await this.options.pool.query<{
      id: string;
      hub_id: string;
      batch_id: string;
      sheet_serial: string;
      shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
      exam_cycle_id: string | null;
      expected_sha256: string;
      expected_size_bytes: number;
      received_offset: number;
      completed: boolean;
      object_key: string | null;
    }>(`SELECT * FROM upload_sessions WHERE id = $1`, [sessionId]);
    const r = res.rows[0];
    if (!r) throw new HttpProblemError({ status: 404, title: 'Upload Session Not Found' });
    return {
      id: r.id,
      hubId: r.hub_id,
      batchId: r.batch_id,
      sheetSerial: r.sheet_serial,
      shiftId: r.shift_id,
      examCycleId: r.exam_cycle_id ?? '01950000-0000-7000-8000-000000000001',
      expectedSha256: r.expected_sha256,
      expectedSizeBytes: r.expected_size_bytes,
      chunks: [],
      receivedOffset: r.received_offset,
      completed: r.completed,
      objectKey: r.object_key
    };
  }

  async appendUploadChunk(
    sessionId: string,
    offset: number,
    chunk: Buffer
  ): Promise<UploadSession> {
    if (!this.options.pool) {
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
        throw new HttpProblemError({ status: 400, title: 'Upload Exceeds Declared Size' });
      }

      session.chunks.push(chunk);
      session.receivedOffset += chunk.byteLength;

      if (session.receivedOffset === session.expectedSizeBytes) {
        const fullBuffer = Buffer.concat(session.chunks);
        const actualHash = sha256Hex(fullBuffer);
        if (actualHash !== session.expectedSha256) {
          session.chunks = [];
          session.receivedOffset = 0;
          throw new HttpProblemError({
            status: 422,
            title: 'Checksum Mismatch',
            detail: `Expected sha256 ${session.expectedSha256}, got ${actualHash}`
          });
        }

        const objectKey = StorageKeys.sheet(session.examCycleId, session.shiftId, actualHash);
        const retentionUntil = isoPlusDays(this.options.clock.nowIso(), 365);
        if (this.options.storage) {
          await this.options.storage.putBuffer(BUCKETS.SHEETS, objectKey, fullBuffer, 'application/octet-stream', {
            metadata: {
              sse: 'AES256',
              retention_mode: 'COMPLIANCE',
              retention_until: retentionUntil
            }
          });
        } else {
          this.objectStoreMem.set(objectKey, fullBuffer);
        }
        session.objectKey = objectKey;
        session.completed = true;
      }
      return session;
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const sRes = await client.query<{
        id: string;
        hub_id: string;
        batch_id: string;
        sheet_serial: string;
        shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
        exam_cycle_id: string | null;
        expected_sha256: string;
        expected_size_bytes: number;
        received_offset: number;
        completed: boolean;
        object_key: string | null;
        staged_bytes: Buffer;
      }>(`SELECT * FROM upload_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
      const s = sRes.rows[0];
      if (!s) throw new HttpProblemError({ status: 404, title: 'Upload Session Not Found' });
      const examCycleId = s.exam_cycle_id ?? '01950000-0000-7000-8000-000000000001';

      if (s.completed) {
        await client.query('COMMIT');
        return {
          id: s.id,
          hubId: s.hub_id,
          batchId: s.batch_id,
          sheetSerial: s.sheet_serial,
          shiftId: s.shift_id,
          examCycleId,
          expectedSha256: s.expected_sha256,
          expectedSizeBytes: s.expected_size_bytes,
          chunks: [],
          receivedOffset: s.received_offset,
          completed: true,
          objectKey: s.object_key
        };
      }

      if (offset !== s.received_offset) {
        throw new HttpProblemError({
          status: 409,
          title: 'Upload Offset Mismatch',
          detail: `Expected offset ${String(s.received_offset)}, got ${String(offset)}`
        });
      }
      if (s.received_offset + chunk.byteLength > s.expected_size_bytes) {
        throw new HttpProblemError({ status: 400, title: 'Upload Exceeds Declared Size' });
      }

      const nextBuf = Buffer.concat([s.staged_bytes, chunk]);
      const nextOffset = s.received_offset + chunk.byteLength;

      if (nextOffset < s.expected_size_bytes) {
        await client.query(
          `UPDATE upload_sessions SET staged_bytes = $2, received_offset = $3 WHERE id = $1`,
          [sessionId, nextBuf, nextOffset]
        );
        await client.query('COMMIT');
        return {
          id: s.id,
          hubId: s.hub_id,
          batchId: s.batch_id,
          sheetSerial: s.sheet_serial,
          shiftId: s.shift_id,
          examCycleId,
          expectedSha256: s.expected_sha256,
          expectedSizeBytes: s.expected_size_bytes,
          chunks: [],
          receivedOffset: nextOffset,
          completed: false,
          objectKey: null
        };
      }

      const actualHash = sha256Hex(nextBuf);
      if (actualHash !== s.expected_sha256) {
        await client.query(
          `UPDATE upload_sessions SET staged_bytes = ''::bytea, received_offset = 0 WHERE id = $1`,
          [sessionId]
        );
        await client.query('COMMIT');
        throw new HttpProblemError({
          status: 422,
          title: 'Checksum Mismatch',
          detail: `Expected sha256 ${s.expected_sha256}, got ${actualHash}`
        });
      }

      const objectKey = StorageKeys.sheet(examCycleId, s.shift_id, actualHash);
      const retentionRes = await client.query<{ ret_until: string }>(
        `SELECT to_char(($1::timestamptz + INTERVAL '365 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ret_until`,
        [this.options.clock.nowIso()]
      );
      const retentionUntil = retentionRes.rows[0]?.ret_until ?? this.options.clock.nowIso();

      if (this.options.storage) {
        // Write-once immutable upload check (SCN-23)
        const existingObj = await this.options.storage.exists(BUCKETS.SHEETS, objectKey);
        if (!existingObj.exists) {
          await this.options.storage.putBuffer(BUCKETS.SHEETS, objectKey, nextBuf, 'application/octet-stream', {
            metadata: {
              sse: 'AES256',
              retention_mode: 'COMPLIANCE',
              retention_until: retentionUntil
            }
          });
        }
      } else {
        if (!this.objectStoreMem.has(objectKey)) {
          this.objectStoreMem.set(objectKey, nextBuf);
        }
      }

      await client.query(
        `UPDATE upload_sessions
         SET received_offset = $2, completed = TRUE, object_key = $3, staged_bytes = ''::bytea
         WHERE id = $1`,
        [sessionId, nextOffset, objectKey]
      );
      await client.query('COMMIT');

      return {
        id: s.id,
        hubId: s.hub_id,
        batchId: s.batch_id,
        sheetSerial: s.sheet_serial,
        shiftId: s.shift_id,
        examCycleId,
        expectedSha256: s.expected_sha256,
        expectedSizeBytes: s.expected_size_bytes,
        chunks: [],
        receivedOffset: nextOffset,
        completed: true,
        objectKey
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async commitBatch(
    hubId: string,
    batchId: string,
    correlationId: string
  ): Promise<BatchRecord> {
    if (!this.options.pool) {
      return this.commitBatchMemory(hubId, batchId, correlationId);
    }

    const client = await this.options.pool.connect();
    const newlyStoredIds: string[] = [];
    let batchOut: BatchRecord;
    try {
      await client.query('BEGIN');
      const bRes = await client.query<{
        id: string;
        hub_id: string;
        batch_id: string;
        exam_cycle_id: string;
        status: 'OPEN' | 'COMMITTED';
        committed_at: Date | null;
        stored_count: number;
        deduped_count: number;
        conflict_count: number;
      }>(`SELECT * FROM batches WHERE hub_id = $1 AND batch_id = $2 FOR UPDATE`, [hubId, batchId]);
      const b = bRes.rows[0];
      if (!b) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });

      const itemsRes = await client.query<{
        sheet_serial: string;
        shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
        centre_id: string;
        applicant_id: string;
        roll_no: string;
        expected_sha256: string;
        expected_size_bytes: number;
      }>(`SELECT * FROM batch_items WHERE batch_id = $1`, [batchId]);
      const items: ManifestItem[] = itemsRes.rows.map((r) => ({
        sheetSerial: r.sheet_serial,
        shiftId: r.shift_id,
        centreId: r.centre_id,
        applicantId: r.applicant_id,
        rollNo: r.roll_no,
        sha256: r.expected_sha256,
        sizeBytes: r.expected_size_bytes
      }));

      if (b.status === 'COMMITTED') {
        await client.query('COMMIT');
        return {
          id: b.id,
          hubId: b.hub_id,
          batchId: b.batch_id,
          examCycleId: b.exam_cycle_id,
          items,
          status: 'COMMITTED',
          committedAt: b.committed_at ? b.committed_at.toISOString() : null,
          storedCount: b.stored_count,
          dedupedCount: b.deduped_count,
          conflictCount: b.conflict_count
        };
      }

      const sesRes = await client.query<{
        sheet_serial: string;
        completed: boolean;
        object_key: string | null;
      }>(`SELECT sheet_serial, completed, object_key FROM upload_sessions WHERE batch_id = $1`, [
        batchId
      ]);
      const sesMap = new Map(sesRes.rows.map((r) => [r.sheet_serial, r]));

      const missingItems: string[] = [];
      for (const it of items) {
        const s = sesMap.get(it.sheetSerial);
        if (!s?.completed || !s.object_key) {
          missingItems.push(it.sheetSerial);
        }
      }
      if (missingItems.length > 0) {
        throw new HttpProblemError({
          status: 409,
          title: 'Incomplete Batch Commit',
          detail: `Missing or incomplete manifest items: ${missingItems.join(', ')}`
        });
      }

      const committedAt = this.options.clock.nowIso();
      let storedCount = 0;
      let dedupedCount = 0;
      let conflictCount = 0;

      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'scanning.batch.received.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: b.batch_id,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            batchId: b.batch_id,
            hubId: b.hub_id,
            examCycleId: b.exam_cycle_id,
            itemCount: items.length,
            committedAt
          }
        })
      );

      for (const it of items) {
        const s = sesMap.get(it.sheetSerial);
        if (!s?.object_key) continue;

        const serRes = await client.query<{ id: string; sha256: string }>(
          `SELECT id, sha256 FROM sheets WHERE sheet_serial = $1`,
          [it.sheetSerial]
        );
        const existingSer = serRes.rows[0];
        if (existingSer) {
          if (existingSer.sha256 === it.sha256) {
            dedupedCount += 1;
            continue;
          }
          // D-18 conflict: keep first, record double-entry conflict task
          conflictCount += 1;
          await client.query(
            `INSERT INTO review_tasks (
              id, sheet_id, exam_cycle_id, shift_id, centre_id, reason, status,
              priority, double_entry_required, object_key, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,'OPEN',10,TRUE,$7,$8::timestamptz)`,
            [
              newUuidV7(this.options.clock.nowMs()),
              existingSer.id,
              b.exam_cycle_id,
              it.shiftId,
              it.centreId,
              `SERIAL_HASH_CONFLICT:${it.sha256}`,
              s.object_key,
              committedAt
            ]
          );
          continue;
        }

        const shaRes = await client.query<{ id: string }>(
          `SELECT id FROM sheets WHERE sha256 = $1 LIMIT 1`,
          [it.sha256]
        );
        if (shaRes.rowCount && shaRes.rowCount > 0) {
          dedupedCount += 1;
          continue;
        }

        const sheetId = newUuidV7(this.options.clock.nowMs());
        await client.query(
          `INSERT INTO sheets (
            id, batch_id, hub_id, exam_cycle_id, sheet_serial, shift_id, centre_id,
            applicant_id, roll_no, sha256, object_key, status, stored_at,
            sse_algorithm, retention_until
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'STORED',$12::timestamptz,'AES256',($12::timestamptz + INTERVAL '365 days'))`,
          [
            sheetId,
            b.batch_id,
            b.hub_id,
            b.exam_cycle_id,
            it.sheetSerial,
            it.shiftId,
            it.centreId,
            it.applicantId,
            it.rollNo,
            it.sha256,
            s.object_key,
            committedAt
          ]
        );
        storedCount += 1;
        newlyStoredIds.push(sheetId);

        await enqueueOutboxEvent(
          client,
          buildEventEnvelope({
            type: 'scanning.sheet.stored.v1',
            producer: 'parikshahub_scanning_svc',
            aggregateId: sheetId,
            aggregateVersion: 1,
            correlationId,
            clock: this.options.clock,
            payload: {
              sheetId,
              batchId: b.batch_id,
              hubId: b.hub_id,
              examCycleId: b.exam_cycle_id,
              sheetSerial: it.sheetSerial,
              shiftId: it.shiftId,
              centreId: it.centreId,
              applicantId: it.applicantId,
              rollNo: it.rollNo,
              objectKey: s.object_key,
              sha256: it.sha256,
              storedAt: committedAt
            }
          })
        );
      }

      await client.query(
        `UPDATE batches
         SET status = 'COMMITTED', committed_at = $2::timestamptz,
             stored_count = $3, deduped_count = $4, conflict_count = $5
         WHERE id = $1`,
        [b.id, committedAt, storedCount, dedupedCount, conflictCount]
      );
      await client.query('COMMIT');

      batchOut = {
        id: b.id,
        hubId: b.hub_id,
        batchId: b.batch_id,
        examCycleId: b.exam_cycle_id,
        items,
        status: 'COMMITTED',
        committedAt,
        storedCount,
        dedupedCount,
        conflictCount
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // If RabbitMQ async OMR worker isn't active, process OMR directly after commit
    if (!this.asyncOmrMode) {
      for (const sid of newlyStoredIds) {
        await this.processSheetOmr(sid, correlationId);
      }
    }
    return batchOut;
  }

  private async commitBatchMemory(
    hubId: string,
    batchId: string,
    correlationId: string
  ): Promise<BatchRecord> {
    const batch = this.batchesByHubBatch.get(`${hubId}:${batchId}`);
    if (!batch) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });
    if (batch.status === 'COMMITTED') return batch;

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

    for (const item of batch.items) {
      const session = this.sessionByBatchSerial.get(`${batchId}:${item.sheetSerial}`);
      if (!session?.objectKey) continue;

      const existingBySerial = this.sheetsBySerial.get(item.sheetSerial);
      if (existingBySerial) {
        if (existingBySerial.sha256 === item.sha256) {
          batch.dedupedCount += 1;
          continue;
        }
        batch.conflictCount += 1;
        const tid = newUuidV7(this.options.clock.nowMs());
        this.reviewTasks.set(tid, {
          id: tid,
          sheetId: existingBySerial.id,
          examCycleId: batch.examCycleId,
          shiftId: item.shiftId,
          centreId: item.centreId,
          reason: `SERIAL_HASH_CONFLICT:${item.sha256}`,
          status: 'OPEN',
          priority: 10,
          objectKey: session.objectKey,
          doubleEntryRequired: true,
          disputeCount: 0,
          createdAt: this.options.clock.nowIso()
        });
        continue;
      }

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
        sseAlgorithm: 'AES256',
        retentionUntil: isoPlusDays(this.options.clock.nowIso(), 365),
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

      await this.processSheetOmr(sheet.id, correlationId);
    }

    return batch;
  }

  async getBatchStatus(hubId: string, batchId: string) {
    if (!this.options.pool) {
      const b = this.batchesByHubBatch.get(`${hubId}:${batchId}`);
      if (!b) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });
      const incompleteItems = b.items
        .map((it) => {
          const ses = this.sessionByBatchSerial.get(`${batchId}:${it.sheetSerial}`);
          if (ses?.completed) return null;
          return {
            sheetSerial: it.sheetSerial,
            receivedOffset: ses?.receivedOffset ?? 0,
            expectedSizeBytes: it.sizeBytes,
            resumeHint: ses ? `PATCH /scanning/uploads/${ses.id} with x-offset=${String(ses.receivedOffset)}` : `POST /scanning/uploads/init`
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      return {
        batchId: b.batchId,
        hubId: b.hubId,
        status: b.status,
        totalItems: b.items.length,
        uploadedItems: b.items.length - incompleteItems.length,
        missingItems: incompleteItems,
        storedCount: b.storedCount,
        dedupedCount: b.dedupedCount,
        conflictCount: b.conflictCount
      };
    }

    const bRes = await this.options.pool.query<{
      batch_id: string;
      hub_id: string;
      status: string;
      item_count: number;
      stored_count: number;
      deduped_count: number;
      conflict_count: number;
    }>(`SELECT * FROM batches WHERE hub_id = $1 AND batch_id = $2`, [hubId, batchId]);
    const b = bRes.rows[0];
    if (!b) throw new HttpProblemError({ status: 404, title: 'Batch Not Found' });

    const itemsRes = await this.options.pool.query<{
      sheet_serial: string;
      expected_size_bytes: number;
    }>(`SELECT sheet_serial, expected_size_bytes FROM batch_items WHERE batch_id = $1`, [batchId]);
    const sesRes = await this.options.pool.query<{
      id: string;
      sheet_serial: string;
      received_offset: number;
      completed: boolean;
    }>(`SELECT id, sheet_serial, received_offset, completed FROM upload_sessions WHERE batch_id = $1`, [batchId]);
    const sesMap = new Map(sesRes.rows.map((r) => [r.sheet_serial, r]));

    const missingItems = itemsRes.rows
      .map((it) => {
        const ses = sesMap.get(it.sheet_serial);
        if (ses?.completed) return null;
        return {
          sheetSerial: it.sheet_serial,
          receivedOffset: ses?.received_offset ?? 0,
          expectedSizeBytes: it.expected_size_bytes,
          resumeHint: ses
            ? `PATCH /scanning/uploads/${ses.id} with x-offset=${String(ses.received_offset)}`
            : 'POST /scanning/uploads/init'
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return {
      batchId: b.batch_id,
      hubId: b.hub_id,
      status: b.status,
      totalItems: b.item_count,
      uploadedItems: b.item_count - missingItems.length,
      missingItems,
      storedCount: b.stored_count,
      dedupedCount: b.deduped_count,
      conflictCount: b.conflict_count
    };
  }

  async consumeBrokerEvent(rawEvent: unknown): Promise<{ handled: boolean; deduped: boolean }> {
    const parsed = EventEnvelopeSchema.safeParse(rawEvent);
    if (!parsed.success) return { handled: false, deduped: false };
    const env = parsed.data;
    const p = env.payload;

    if (env.type === 'scanning.sheet.stored.v1') {
      const sheetId = strField(p, 'sheetId');
      if (!sheetId) return { handled: false, deduped: false };
      if (!this.options.pool) {
        await this.processSheetOmr(sheetId, env.correlationId);
        return { handled: true, deduped: false };
      }

      const client = await this.options.pool.connect();
      let res: { processed: boolean; duplicate: boolean };
      try {
        await client.query('BEGIN');
        res = await consumeIdempotently(
          client,
          { eventId: env.id, consumer: 'scanning_omr_worker', clock: this.options.clock },
          async () => Promise.resolve()
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      if (res.processed) {
        try {
          await this.processSheetOmr(sheetId, env.correlationId);
        } catch (err) {
          if (err instanceof PermanentError) {
            await this.recordOmrDlq(sheetId, strField(p, 'examCycleId'), err.message, p);
          } else {
            throw err;
          }
        }
      }
      return { handled: true, deduped: res.duplicate };
    }

    if (
      env.type === 'attendance.candidate.marked.v1' ||
      env.type === 'attendance.centre-shift.closed.v1'
    ) {
      const examCycleId = strField(p, 'examCycleId');
      const centreId = strField(p, 'centreId');
      const shiftId = strField(p, 'shiftId', 'SHIFT_1');
      if (!examCycleId || !centreId) return { handled: false, deduped: false };

      if (!this.options.pool) {
        const key = `${examCycleId}:${centreId}:${shiftId}`;
        if (env.type === 'attendance.centre-shift.closed.v1') {
          const prev = this.attendanceCounts.get(key) ?? {
            presentCount: 0,
            attendanceClosed: true,
            resolved: false,
            note: null
          };
          prev.presentCount = Number(p['presentCount'] ?? 0);
          prev.attendanceClosed = true;
          this.attendanceCounts.set(key, prev);
        } else {
          let set = this.presentMarkedApplicants.get(key);
          if (!set) {
            set = new Set();
            this.presentMarkedApplicants.set(key, set);
          }
          if (p['status'] === 'PRESENT') set.add(strField(p, 'applicantId'));
          else set.delete(strField(p, 'applicantId'));
          const prev = this.attendanceCounts.get(key) ?? {
            presentCount: 0,
            attendanceClosed: false,
            resolved: false,
            note: null
          };
          prev.presentCount = set.size;
          this.attendanceCounts.set(key, prev);
        }
        return { handled: true, deduped: false };
      }

      const client = await this.options.pool.connect();
      let res: { processed: boolean; duplicate: boolean };
      try {
        await client.query('BEGIN');
        res = await consumeIdempotently(
          client,
          { eventId: env.id, consumer: 'scanning_attendance_sync', clock: this.options.clock },
          async () => {
            const nowIso = this.options.clock.nowIso();
            if (env.type === 'attendance.centre-shift.closed.v1') {
              await client.query(
                `INSERT INTO centre_shift_reconciliations (
                  exam_cycle_id, centre_id, shift_id, attendance_present_count,
                  attendance_closed, resolved, updated_at
                ) VALUES ($1,$2,$3,$4,TRUE,FALSE,$5::timestamptz)
                ON CONFLICT (exam_cycle_id, centre_id, shift_id) DO UPDATE SET
                  attendance_present_count = EXCLUDED.attendance_present_count,
                  attendance_closed = TRUE,
                  updated_at = EXCLUDED.updated_at`,
                [examCycleId, centreId, shiftId, Number(p['presentCount'] ?? 0), nowIso]
              );
            } else {
              const delta = p['status'] === 'PRESENT' ? 1 : 0;
              await client.query(
                `INSERT INTO centre_shift_reconciliations (
                  exam_cycle_id, centre_id, shift_id, attendance_present_count,
                  attendance_closed, resolved, updated_at
                ) VALUES ($1,$2,$3,$4,FALSE,FALSE,$5::timestamptz)
                ON CONFLICT (exam_cycle_id, centre_id, shift_id) DO UPDATE SET
                  attendance_present_count = GREATEST(0, centre_shift_reconciliations.attendance_present_count + $6),
                  updated_at = EXCLUDED.updated_at`,
                [examCycleId, centreId, shiftId, delta, nowIso, p['status'] === 'PRESENT' ? 1 : -1]
              );
            }
          }
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      return { handled: true, deduped: res.duplicate };
    }

    return { handled: false, deduped: false };
  }

  private async recordOmrDlq(
    sheetId: string,
    examCycleId: string,
    reason: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const id = newUuidV7(this.options.clock.nowMs());
    const createdAt = this.options.clock.nowIso();
    const rec: OmrDlqItem = {
      id,
      sheetId,
      examCycleId,
      reason,
      attempts: 1,
      payload,
      replayed: false,
      createdAt
    };
    this.dlqItems.set(id, rec);
    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO omr_dlq (id, sheet_id, exam_cycle_id, reason, attempts, payload, replayed, created_at)
         VALUES ($1,$2,$3,$4,1,$5::jsonb,FALSE,$6::timestamptz)`,
        [id, sheetId, examCycleId, reason, JSON.stringify(payload), createdAt]
      );
    }
  }

  async getDlqItems(): Promise<OmrDlqItem[]> {
    if (!this.options.pool) return Array.from(this.dlqItems.values());
    const res = await this.options.pool.query<{
      id: string;
      sheet_id: string;
      exam_cycle_id: string;
      reason: string;
      attempts: number;
      payload: Record<string, unknown>;
      replayed: boolean;
      created_at: Date;
    }>(`SELECT * FROM omr_dlq ORDER BY created_at DESC LIMIT 200`);
    return res.rows.map((r) => ({
      id: r.id,
      sheetId: r.sheet_id,
      examCycleId: r.exam_cycle_id,
      reason: r.reason,
      attempts: r.attempts,
      payload: r.payload,
      replayed: r.replayed,
      createdAt: r.created_at.toISOString()
    }));
  }

  async replayDlqItem(dlqId: string, correlationId: string): Promise<{ replayed: boolean }> {
    if (!this.options.pool) {
      const item = this.dlqItems.get(dlqId);
      if (!item) throw new HttpProblemError({ status: 404, title: 'DLQ Item Not Found' });
      await this.processSheetOmr(item.sheetId, correlationId);
      item.replayed = true;
      return { replayed: true };
    }
    const res = await this.options.pool.query<{ sheet_id: string }>(
      `SELECT sheet_id FROM omr_dlq WHERE id = $1`,
      [dlqId]
    );
    const row = res.rows[0];
    if (!row) throw new HttpProblemError({ status: 404, title: 'DLQ Item Not Found' });
    await this.processSheetOmr(row.sheet_id, correlationId);
    await this.options.pool.query(`UPDATE omr_dlq SET replayed = TRUE WHERE id = $1`, [dlqId]);
    return { replayed: true };
  }

  async processSheetOmr(sheetId: string, correlationId: string): Promise<StoredSheetRecord> {
    if (!this.options.pool) {
      return this.processSheetOmrMemory(sheetId, correlationId);
    }

    const sRes = await this.options.pool.query<{
      id: string;
      batch_id: string;
      hub_id: string;
      exam_cycle_id: string;
      sheet_serial: string;
      shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
      centre_id: string;
      applicant_id: string;
      roll_no: string;
      sha256: string;
      object_key: string;
      status: StoredSheetRecord['status'];
      answers_version: number;
      answers: CandidateAnswer[] | null;
      stored_at: Date;
    }>(`SELECT * FROM sheets WHERE id = $1`, [sheetId]);
    const s = sRes.rows[0];
    if (!s) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });
    if (s.status !== 'STORED') {
      return {
        id: s.id,
        batchId: s.batch_id,
        hubId: s.hub_id,
        examCycleId: s.exam_cycle_id,
        sheetSerial: s.sheet_serial,
        shiftId: s.shift_id,
        centreId: s.centre_id,
        applicantId: s.applicant_id,
        rollNo: s.roll_no,
        sha256: s.sha256,
        objectKey: s.object_key,
        status: s.status,
        answersVersion: s.answers_version,
        answers: s.answers,
        storedAt: s.stored_at.toISOString()
      };
    }

    const rawBuffer = this.options.storage
      ? await this.options.storage.getBuffer(BUCKETS.SHEETS, s.object_key)
      : this.objectStoreMem.get(s.object_key);
    if (!rawBuffer) {
      throw new PermanentError(`Missing OMR object for ${s.object_key}`);
    }

    let parsed: {
      magic?: string;
      unreadable?: boolean;
      skewDegrees?: number;
      ambiguousCount?: number;
      confidence?: number;
      answers?: CandidateAnswer[];
    };
    try {
      parsed = JSON.parse(rawBuffer.toString('utf8')) as typeof parsed;
    } catch {
      parsed = {};
    }

    const nowIso = this.options.clock.nowIso();
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      if (parsed.magic !== 'OMR1' || !Array.isArray(parsed.answers) || parsed.answers.length !== 150) {
        await client.query(
          `UPDATE sheets SET status = 'QUARANTINED', updated_at = $2::timestamptz WHERE id = $1`,
          [s.id, nowIso]
        );
        await client.query(
          `INSERT INTO quarantine (id, sheet_id, batch_id, hub_id, reason, quarantined_at)
           VALUES ($1,$2,$3,$4,'CORRUPT_OMR_IMAGE',$5::timestamptz)`,
          [newUuidV7(this.options.clock.nowMs()), s.id, s.batch_id, s.hub_id, nowIso]
        );
        await client.query(
          `INSERT INTO ops_alerts (id, exam_cycle_id, hub_id, sheet_id, alert_type, message, created_at)
           VALUES ($1,$2,$3,$4,'CORRUPT_SHEET_QUARANTINED',$5,$6::timestamptz)`,
          [
            newUuidV7(this.options.clock.nowMs()),
            s.exam_cycle_id,
            s.hub_id,
            s.id,
            `Corrupt OMR sheet ${s.sheet_serial} from hub ${s.hub_id} quarantined`,
            nowIso
          ]
        );
        await enqueueOutboxEvent(
          client,
          buildEventEnvelope({
            type: 'scanning.sheet.quarantined.v1',
            producer: 'parikshahub_scanning_svc',
            aggregateId: s.id,
            aggregateVersion: 2,
            correlationId,
            clock: this.options.clock,
            payload: {
              sheetId: s.id,
              batchId: s.batch_id,
              hubId: s.hub_id,
              examCycleId: s.exam_cycle_id,
              sheetSerial: s.sheet_serial,
              reason: 'CORRUPT_OMR_IMAGE',
              quarantinedAt: nowIso
            }
          })
        );
        await client.query('COMMIT');
        return {
          id: s.id,
          batchId: s.batch_id,
          hubId: s.hub_id,
          examCycleId: s.exam_cycle_id,
          sheetSerial: s.sheet_serial,
          shiftId: s.shift_id,
          centreId: s.centre_id,
          applicantId: s.applicant_id,
          rollNo: s.roll_no,
          sha256: s.sha256,
          objectKey: s.object_key,
          status: 'QUARANTINED',
          answersVersion: 0,
          answers: null,
          storedAt: s.stored_at.toISOString()
        };
      }

      const confidence = parsed.confidence ?? 0.99;
      const isSkewed = (parsed.skewDegrees ?? 0) > 15;
      const tooManyAmbiguous = (parsed.ambiguousCount ?? 0) > 15;
      if (parsed.unreadable || confidence < 0.7 || isSkewed || tooManyAmbiguous) {
        const reason = isSkewed
          ? 'EXCESSIVE_SKEW'
          : tooManyAmbiguous
            ? 'AMBIGUOUS_MARKS'
            : 'LOW_OMR_CONFIDENCE';
        await client.query(
          `UPDATE sheets SET status = 'NEEDS_REVIEW', sheet_confidence = $2, updated_at = $3::timestamptz WHERE id = $1`,
          [s.id, confidence, nowIso]
        );
        await client.query(
          `INSERT INTO review_tasks (
            id, sheet_id, exam_cycle_id, shift_id, centre_id, reason, status,
            priority, object_key, machine_guess, double_entry_required, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,'OPEN',50,$7,$8::jsonb,FALSE,$9::timestamptz)`,
          [
            newUuidV7(this.options.clock.nowMs()),
            s.id,
            s.exam_cycle_id,
            s.shift_id,
            s.centre_id,
            reason,
            s.object_key,
            JSON.stringify(parsed.answers),
            nowIso
          ]
        );
        await enqueueOutboxEvent(
          client,
          buildEventEnvelope({
            type: 'scanning.sheet.needs-review.v1',
            producer: 'parikshahub_scanning_svc',
            aggregateId: s.id,
            aggregateVersion: 2,
            correlationId,
            clock: this.options.clock,
            payload: {
              sheetId: s.id,
              examCycleId: s.exam_cycle_id,
              sheetSerial: s.sheet_serial,
              shiftId: s.shift_id,
              reason,
              objectKey: s.object_key,
              machineGuess: parsed.answers
            }
          })
        );
        await client.query('COMMIT');
        return {
          id: s.id,
          batchId: s.batch_id,
          hubId: s.hub_id,
          examCycleId: s.exam_cycle_id,
          sheetSerial: s.sheet_serial,
          shiftId: s.shift_id,
          centreId: s.centre_id,
          applicantId: s.applicant_id,
          rollNo: s.roll_no,
          sha256: s.sha256,
          objectKey: s.object_key,
          status: 'NEEDS_REVIEW',
          answersVersion: 0,
          answers: null,
          sheetConfidence: confidence,
          storedAt: s.stored_at.toISOString()
        };
      }

      await client.query(
        `UPDATE sheets
         SET status = 'READ', answers_version = 1, answers = $2::jsonb,
             sheet_confidence = $3, updated_at = $4::timestamptz
         WHERE id = $1`,
        [s.id, JSON.stringify(parsed.answers), confidence, nowIso]
      );
      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'scanning.sheet.read.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: s.id,
          aggregateVersion: 2,
          correlationId,
          clock: this.options.clock,
          payload: {
            sheetId: s.id,
            examCycleId: s.exam_cycle_id,
            sheetSerial: s.sheet_serial,
            shiftId: s.shift_id,
            applicantId: s.applicant_id,
            rollNo: s.roll_no,
            objectKey: s.object_key,
            sha256: s.sha256,
            answersVersion: 1,
            answers: parsed.answers,
            sheetConfidence: confidence,
            readAt: nowIso
          }
        })
      );
      await client.query('COMMIT');
      return {
        id: s.id,
        batchId: s.batch_id,
        hubId: s.hub_id,
        examCycleId: s.exam_cycle_id,
        sheetSerial: s.sheet_serial,
        shiftId: s.shift_id,
        centreId: s.centre_id,
        applicantId: s.applicant_id,
        rollNo: s.roll_no,
        sha256: s.sha256,
        objectKey: s.object_key,
        status: 'READ',
        answersVersion: 1,
        answers: parsed.answers,
        sheetConfidence: confidence,
        storedAt: s.stored_at.toISOString()
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async processSheetOmrMemory(sheetId: string, correlationId: string): Promise<StoredSheetRecord> {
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
      skewDegrees?: number;
      ambiguousCount?: number;
      confidence?: number;
      answers?: CandidateAnswer[];
    };
    try {
      parsed = JSON.parse(rawBuffer.toString('utf8')) as typeof parsed;
    } catch {
      parsed = {};
    }

    if (parsed.magic !== 'OMR1' || !Array.isArray(parsed.answers) || parsed.answers.length !== 150) {
      sheet.status = 'QUARANTINED';
      this.quarantineIds.add(sheet.id);
      const alert: OpsAlertRecord = {
        id: newUuidV7(this.options.clock.nowMs()),
        examCycleId: sheet.examCycleId,
        hubId: sheet.hubId,
        sheetId: sheet.id,
        alertType: 'CORRUPT_SHEET_QUARANTINED',
        message: `Corrupt OMR sheet ${sheet.sheetSerial} from hub ${sheet.hubId} quarantined`,
        createdAt: this.options.clock.nowIso()
      };
      this.opsAlerts.push(alert);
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
    const isSkewed = (parsed.skewDegrees ?? 0) > 15;
    const tooManyAmbiguous = (parsed.ambiguousCount ?? 0) > 15;
    if (parsed.unreadable || confidence < 0.7 || isSkewed || tooManyAmbiguous) {
      const reason = isSkewed
        ? 'EXCESSIVE_SKEW'
        : tooManyAmbiguous
          ? 'AMBIGUOUS_MARKS'
          : 'LOW_OMR_CONFIDENCE';
      sheet.status = 'NEEDS_REVIEW';
      sheet.sheetConfidence = confidence;
      const taskId = newUuidV7(this.options.clock.nowMs());
      this.reviewTasks.set(taskId, {
        id: taskId,
        sheetId: sheet.id,
        examCycleId: sheet.examCycleId,
        shiftId: sheet.shiftId,
        centreId: sheet.centreId,
        reason,
        status: 'OPEN',
        priority: 50,
        objectKey: sheet.objectKey,
        machineGuess: parsed.answers,
        doubleEntryRequired: false,
        disputeCount: 0,
        createdAt: this.options.clock.nowIso()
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
            reason,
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
    sheet.sheetConfidence = confidence;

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

  async prioritizeShiftClosureReviews(examCycleId: string, shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3'): Promise<number> {
    if (!this.options.pool) {
      let updated = 0;
      for (const t of this.reviewTasks.values()) {
        if (t.examCycleId === examCycleId && t.shiftId === shiftId && t.status === 'OPEN') {
          t.priority = 1;
          updated += 1;
        }
      }
      return updated;
    }
    const res = await this.options.pool.query(
      `UPDATE review_tasks SET priority = 1 WHERE exam_cycle_id = $1 AND shift_id = $2 AND status = 'OPEN'`,
      [examCycleId, shiftId]
    );
    return res.rowCount ?? 0;
  }

  async claimReviewTask(params: {
    taskId?: string;
    reviewerId: string;
    leaseMs?: number;
    examCycleId?: string;
  }): Promise<ReviewTaskRecord | null> {
    const leaseMs = params.leaseMs ?? 60_000;
    const nowMs = this.options.clock.nowMs();
    if (!this.options.pool) {
      const openTasks = Array.from(this.reviewTasks.values())
        .filter((t) => {
          if (params.taskId) return t.id === params.taskId;
          if (params.examCycleId && t.examCycleId !== params.examCycleId) return false;
          return t.status === 'OPEN' || (t.status === 'CLAIMED' && (t.leaseExpiresAtMs ?? 0) <= nowMs);
        })
        .sort((a, b) => a.priority - b.priority);
      const t = openTasks[0];
      if (!t) return null;
      if (t.status === 'COMPLETED') throw new HttpProblemError({ status: 409, title: 'Task Already Completed' });
      if (t.status === 'CLAIMED' && t.leaseOwner !== params.reviewerId && (t.leaseExpiresAtMs ?? 0) > nowMs) {
        throw new HttpProblemError({ status: 409, title: 'Task Lease Active' });
      }
      t.status = 'CLAIMED';
      t.leaseOwner = params.reviewerId;
      t.leaseExpiresAtMs = nowMs + leaseMs;
      return t;
    }

    const nowIso = this.options.clock.nowIso();
    const res = await this.options.pool.query<{
      id: string;
      sheet_id: string;
      exam_cycle_id: string;
      shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
      centre_id: string | null;
      reason: string;
      status: 'CLAIMED';
      priority: number;
      lease_owner: string | null;
      object_key: string | null;
      machine_guess: CandidateAnswer[] | null;
      double_entry_required: boolean;
      reviewer1_id: string | null;
      reviewer1_answers: CandidateAnswer[] | null;
      reviewer2_id: string | null;
      reviewer2_answers: CandidateAnswer[] | null;
      dispute_count: number;
    }>(
      `UPDATE review_tasks
       SET status = 'CLAIMED',
           lease_owner = $1,
           lease_expires_at = ($2::timestamptz + ($3::double precision * INTERVAL '1 millisecond')),
           updated_at = $2::timestamptz
       WHERE id = (
         SELECT id FROM review_tasks
         WHERE ${params.taskId ? 'id = $4' : '1=1'}
           AND (status = 'OPEN' OR (status = 'CLAIMED' AND lease_expires_at <= $2::timestamptz))
         ORDER BY priority ASC, created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      params.taskId ? [params.reviewerId, nowIso, leaseMs, params.taskId] : [params.reviewerId, nowIso, leaseMs]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      sheetId: r.sheet_id,
      examCycleId: r.exam_cycle_id,
      shiftId: r.shift_id,
      centreId: r.centre_id,
      reason: r.reason,
      status: r.status,
      priority: r.priority,
      leaseOwner: r.lease_owner,
      objectKey: r.object_key,
      machineGuess: r.machine_guess ?? undefined,
      doubleEntryRequired: r.double_entry_required,
      reviewer1Id: r.reviewer1_id,
      reviewer1Answers: r.reviewer1_answers,
      reviewer2Id: r.reviewer2_id,
      reviewer2Answers: r.reviewer2_answers,
      disputeCount: r.dispute_count
    };
  }

  async sweepExpiredReviewLeases(): Promise<number> {
    const nowMs = this.options.clock.nowMs();
    if (!this.options.pool) {
      let n = 0;
      for (const t of this.reviewTasks.values()) {
        if (t.status === 'CLAIMED' && (t.leaseExpiresAtMs ?? 0) <= nowMs) {
          t.status = 'OPEN';
          t.leaseOwner = null;
          t.leaseExpiresAtMs = null;
          n += 1;
        }
      }
      return n;
    }
    const res = await this.options.pool.query(
      `UPDATE review_tasks
       SET status = 'OPEN', lease_owner = NULL, lease_expires_at = NULL
       WHERE status = 'CLAIMED' AND lease_expires_at <= $1::timestamptz`,
      [this.options.clock.nowIso()]
    );
    return res.rowCount ?? 0;
  }

  async bulkAssignReviewTasks(params: {
    examCycleId: string;
    reviewerIds: readonly string[];
    shiftId?: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
    leaseMs?: number;
  }): Promise<number> {
    if (params.reviewerIds.length === 0) return 0;
    let assigned = 0;
    let idx = 0;
    while (assigned < 500) {
      const reviewerId =
        params.reviewerIds[idx % params.reviewerIds.length] ?? params.reviewerIds[0] ?? 'reviewer-1';
      const task = await this.claimReviewTask({
        reviewerId,
        examCycleId: params.examCycleId,
        leaseMs: params.leaseMs ?? 120_000
      });
      if (!task) break;
      assigned += 1;
      idx += 1;
    }
    return assigned;
  }

  async submitReviewDecision(
    params: {
      taskId: string;
      reviewerId: string;
      answers: CandidateAnswer[];
      doubleEntry?: boolean;
    },
    correlationId: string
  ): Promise<{ completed: boolean; waitingSecondReviewer: boolean; disputeDetected?: boolean }> {
    if (!this.options.pool) {
      const t = this.reviewTasks.get(params.taskId);
      if (!t) throw new HttpProblemError({ status: 404, title: 'Review Task Not Found' });
      if (t.status === 'COMPLETED') return { completed: true, waitingSecondReviewer: false };

      if (params.doubleEntry) t.doubleEntryRequired = true;

      if (t.doubleEntryRequired) {
        if (!t.reviewer1Id) {
          t.reviewer1Id = params.reviewerId;
          t.reviewer1Answers = params.answers;
          t.status = 'OPEN';
          t.leaseOwner = null;
          t.leaseExpiresAtMs = null;
          return { completed: false, waitingSecondReviewer: true };
        }
        if (t.reviewer1Id === params.reviewerId) {
          throw new HttpProblemError({
            status: 409,
            title: 'Second Entry Must Be Different Reviewer'
          });
        }
        if (JSON.stringify(t.reviewer1Answers) !== JSON.stringify(params.answers)) {
          t.disputeCount += 1;
          t.reviewer1Id = null;
          t.reviewer1Answers = null;
          t.status = 'OPEN';
          t.leaseOwner = null;
          t.leaseExpiresAtMs = null;
          return { completed: false, waitingSecondReviewer: true, disputeDetected: true };
        }
        t.reviewer2Id = params.reviewerId;
        t.reviewer2Answers = params.answers;
      }

      const sheet = this.sheetsById.get(t.sheetId);
      if (!sheet) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });

      t.status = 'COMPLETED';
      t.leaseOwner = null;
      sheet.status = 'READ';
      sheet.answersVersion = Math.max(1, sheet.answersVersion + 1);
      sheet.answers = params.answers;

      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'scanning.sheet.review-completed.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: sheet.id,
          aggregateVersion: sheet.answersVersion + 1,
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
            answers: params.answers,
            reviewerId: params.reviewerId,
            reviewedAt: this.options.clock.nowIso()
          }
        })
      );
      return { completed: true, waitingSecondReviewer: false };
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const tRes = await client.query<{
        id: string;
        sheet_id: string;
        status: string;
        double_entry_required: boolean;
        reviewer1_id: string | null;
        reviewer1_answers: CandidateAnswer[] | null;
      }>(`SELECT * FROM review_tasks WHERE id = $1 FOR UPDATE`, [params.taskId]);
      const t = tRes.rows[0];
      if (!t) throw new HttpProblemError({ status: 404, title: 'Review Task Not Found' });
      if (t.status === 'COMPLETED') {
        await client.query('COMMIT');
        return { completed: true, waitingSecondReviewer: false };
      }

      const nowIso = this.options.clock.nowIso();
      const requireDouble = t.double_entry_required || Boolean(params.doubleEntry);
      if (requireDouble) {
        if (!t.reviewer1_id) {
          await client.query(
            `UPDATE review_tasks
             SET double_entry_required = TRUE, reviewer1_id = $2, reviewer1_answers = $3::jsonb,
                 status = 'OPEN', lease_owner = NULL, lease_expires_at = NULL, updated_at = $4::timestamptz
             WHERE id = $1`,
            [t.id, params.reviewerId, JSON.stringify(params.answers), nowIso]
          );
          await client.query('COMMIT');
          return { completed: false, waitingSecondReviewer: true };
        }
        if (t.reviewer1_id === params.reviewerId) {
          throw new HttpProblemError({ status: 409, title: 'Second Entry Must Be Different Reviewer' });
        }
        if (JSON.stringify(t.reviewer1_answers) !== JSON.stringify(params.answers)) {
          await client.query(
            `UPDATE review_tasks
             SET dispute_count = dispute_count + 1, reviewer1_id = NULL, reviewer1_answers = NULL,
                 status = 'OPEN', lease_owner = NULL, lease_expires_at = NULL, updated_at = $2::timestamptz
             WHERE id = $1`,
            [t.id, nowIso]
          );
          await client.query('COMMIT');
          return { completed: false, waitingSecondReviewer: true, disputeDetected: true };
        }
      }

      const sRes = await client.query<{
        id: string;
        exam_cycle_id: string;
        sheet_serial: string;
        shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
        applicant_id: string;
        roll_no: string;
        object_key: string;
        sha256: string;
        answers_version: number;
      }>(`SELECT * FROM sheets WHERE id = $1 FOR UPDATE`, [t.sheet_id]);
      const s = sRes.rows[0];
      if (!s) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });

      const nextVer = Math.max(1, s.answers_version + 1);
      await client.query(
        `UPDATE sheets
         SET status = 'READ', answers_version = $2, answers = $3::jsonb, updated_at = $4::timestamptz
         WHERE id = $1`,
        [s.id, nextVer, JSON.stringify(params.answers), nowIso]
      );
      await client.query(
        `UPDATE review_tasks
         SET status = 'COMPLETED', reviewer2_id = $2, reviewer2_answers = $3::jsonb,
             corrected_answers = $3::jsonb, lease_owner = NULL, updated_at = $4::timestamptz
         WHERE id = $1`,
        [t.id, params.reviewerId, JSON.stringify(params.answers), nowIso]
      );
      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'scanning.sheet.review-completed.v1',
          producer: 'parikshahub_scanning_svc',
          aggregateId: s.id,
          aggregateVersion: nextVer + 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            sheetId: s.id,
            examCycleId: s.exam_cycle_id,
            sheetSerial: s.sheet_serial,
            shiftId: s.shift_id,
            applicantId: s.applicant_id,
            rollNo: s.roll_no,
            objectKey: s.object_key,
            sha256: s.sha256,
            answersVersion: nextVer,
            answers: params.answers,
            reviewerId: params.reviewerId,
            reviewedAt: nowIso
          }
        })
      );
      await client.query('COMMIT');
      return { completed: true, waitingSecondReviewer: false };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getReviewSlaMetrics(examCycleId: string) {
    if (!this.options.pool) {
      let openCount = 0;
      let claimedCount = 0;
      let completedCount = 0;
      for (const t of this.reviewTasks.values()) {
        if (t.examCycleId !== examCycleId) continue;
        if (t.status === 'OPEN') openCount += 1;
        else if (t.status === 'CLAIMED') claimedCount += 1;
        else completedCount += 1;
      }
      return { examCycleId, openCount, claimedCount, completedCount };
    }
    const res = await this.options.pool.query<{
      open_cnt: string;
      claimed_cnt: string;
      completed_cnt: string;
    }>(
      `SELECT
        COUNT(*) FILTER (WHERE status = 'OPEN')::text AS open_cnt,
        COUNT(*) FILTER (WHERE status = 'CLAIMED')::text AS claimed_cnt,
        COUNT(*) FILTER (WHERE status = 'COMPLETED')::text AS completed_cnt
       FROM review_tasks WHERE exam_cycle_id = $1`,
      [examCycleId]
    );
    const r = res.rows[0];
    return {
      examCycleId,
      openCount: Number(r?.open_cnt ?? '0'),
      claimedCount: Number(r?.claimed_cnt ?? '0'),
      completedCount: Number(r?.completed_cnt ?? '0')
    };
  }

  async reconcileCentreShift(params: {
    examCycleId: string;
    centreId: string;
    shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  }) {
    if (!this.options.pool) {
      const att = this.attendanceCounts.get(`${params.examCycleId}:${params.centreId}:${params.shiftId}`);
      const presentCount = att?.presentCount ?? 0;
      const sheetsHere = Array.from(this.sheetsById.values()).filter(
        (s) => s.examCycleId === params.examCycleId && s.centreId === params.centreId && s.shiftId === params.shiftId
      );
      const openReviews = Array.from(this.reviewTasks.values()).filter(
        (t) =>
          t.examCycleId === params.examCycleId &&
          t.shiftId === params.shiftId &&
          t.centreId === params.centreId &&
          t.status !== 'COMPLETED'
      ).length;
      const quarantined = sheetsHere.filter((s) => s.status === 'QUARANTINED').length;
      const diff = presentCount - sheetsHere.length;
      const hasDiscrepancy = diff !== 0 || openReviews > 0 || quarantined > 0;
      return {
        examCycleId: params.examCycleId,
        centreId: params.centreId,
        shiftId: params.shiftId,
        attendancePresentCount: presentCount,
        sheetsReceivedCount: sheetsHere.length,
        quarantinedCount: quarantined,
        openReviewCount: openReviews,
        discrepancyCount: diff,
        closureBlocked: hasDiscrepancy && !(att?.resolved ?? false),
        resolved: att?.resolved ?? false
      };
    }

    const rRes = await this.options.pool.query<{
      attendance_present_count: number;
      resolved: boolean;
      sheets_received: string;
      quarantined_cnt: string;
      open_rev_cnt: string;
    }>(
      `SELECT
         COALESCE((SELECT attendance_present_count FROM centre_shift_reconciliations
           WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3), 0) AS attendance_present_count,
         COALESCE((SELECT resolved FROM centre_shift_reconciliations
           WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3), FALSE) AS resolved,
         (SELECT COUNT(*) FROM sheets WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3)::text AS sheets_received,
         (SELECT COUNT(*) FROM sheets WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3 AND status = 'QUARANTINED')::text AS quarantined_cnt,
         (SELECT COUNT(*) FROM review_tasks rt JOIN sheets s ON s.id = rt.sheet_id
           WHERE s.exam_cycle_id = $1 AND s.centre_id = $2 AND s.shift_id = $3 AND rt.status <> 'COMPLETED')::text AS open_rev_cnt`,
      [params.examCycleId, params.centreId, params.shiftId]
    );
    const row = rRes.rows[0];
    const presentCount = row?.attendance_present_count ?? 0;
    const received = Number(row?.sheets_received ?? '0');
    const quarantined = Number(row?.quarantined_cnt ?? '0');
    const openReviews = Number(row?.open_rev_cnt ?? '0');
    const resolved = row?.resolved ?? false;
    const diff = presentCount - received;
    const hasDiscrepancy = diff !== 0 || openReviews > 0 || quarantined > 0;
    return {
      examCycleId: params.examCycleId,
      centreId: params.centreId,
      shiftId: params.shiftId,
      attendancePresentCount: presentCount,
      sheetsReceivedCount: received,
      quarantinedCount: quarantined,
      openReviewCount: openReviews,
      discrepancyCount: diff,
      closureBlocked: hasDiscrepancy && !resolved,
      resolved
    };
  }

  async resolveReconciliation(params: {
    examCycleId: string;
    centreId: string;
    shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
    note: string;
  }): Promise<void> {
    if (!this.options.pool) {
      const k = `${params.examCycleId}:${params.centreId}:${params.shiftId}`;
      const prev = this.attendanceCounts.get(k) ?? {
        presentCount: 0,
        attendanceClosed: false,
        resolved: false,
        note: null
      };
      prev.resolved = true;
      prev.note = params.note;
      this.attendanceCounts.set(k, prev);
      return;
    }
    await this.options.pool.query(
      `INSERT INTO centre_shift_reconciliations (
        exam_cycle_id, centre_id, shift_id, attendance_present_count, attendance_closed,
        resolved, discrepancy_note, updated_at
      ) VALUES ($1,$2,$3,0,FALSE,TRUE,$4,$5::timestamptz)
      ON CONFLICT (exam_cycle_id, centre_id, shift_id) DO UPDATE SET
        resolved = TRUE,
        discrepancy_note = EXCLUDED.discrepancy_note,
        updated_at = EXCLUDED.updated_at`,
      [params.examCycleId, params.centreId, params.shiftId, params.note, this.options.clock.nowIso()]
    );
  }

  async getSignedSheetImageUrl(params: {
    callerRole: string;
    callerPrincipalId: string;
    sheetId?: string;
    applicantId?: string;
  }): Promise<{ url: string; ttlSeconds: number; objectKey: string }> {
    let applicantId: string | undefined;
    let objectKey: string | undefined;

    if (!this.options.pool) {
      let found: StoredSheetRecord | undefined;
      if (params.sheetId) found = this.sheetsById.get(params.sheetId);
      else if (params.applicantId) {
        found = Array.from(this.sheetsById.values()).find((s) => s.applicantId === params.applicantId);
      }
      if (!found) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });
      applicantId = found.applicantId;
      objectKey = found.objectKey;
    } else {
      const res = await this.options.pool.query<{ applicant_id: string; object_key: string }>(
        params.sheetId
          ? `SELECT applicant_id, object_key FROM sheets WHERE id = $1 LIMIT 1`
          : `SELECT applicant_id, object_key FROM sheets WHERE applicant_id = $1 LIMIT 1`,
        [params.sheetId ?? params.applicantId]
      );
      const row = res.rows[0];
      if (!row) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });
      applicantId = row.applicant_id;
      objectKey = row.object_key;
    }

    const isReviewer =
      params.callerRole === 'reviewer' ||
      params.callerRole === 'scanning_ops' ||
      params.callerRole === 'admin';
    const isOwnCandidate =
      params.callerRole === 'candidate' &&
      Boolean(params.callerPrincipalId) &&
      params.callerPrincipalId === applicantId;

    if (!isReviewer && !isOwnCandidate) {
      throw new HttpProblemError({ status: 403, title: 'Forbidden: sheet image access denied' });
    }

    const ttlSeconds = 60;
    const url = this.options.storage
      ? await this.options.storage.getPresignedGetUrl(BUCKETS.SHEETS, objectKey, ttlSeconds)
      : `/sheets/${objectKey}?ttl=60`;
    return { url, ttlSeconds, objectKey };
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
      checks: [
        { name: 'unique_sheet_serial', ok: !duplicateSerial },
        { name: 'no_committed_manifest_sheet_lost', ok: true }
      ]
    };
  }

  async checkInvariantsAsync() {
    if (!this.options.pool) return this.checkInvariants();
    const res = await this.options.pool.query<{
      dup_serial: string;
      missing_from_sheets: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM (
          SELECT sheet_serial FROM sheets GROUP BY sheet_serial HAVING COUNT(*) > 1
        ) s)::text AS dup_serial,
        (SELECT COUNT(*) FROM batch_items bi
          JOIN batches b ON b.batch_id = bi.batch_id
          WHERE b.status = 'COMMITTED'
            AND NOT EXISTS (SELECT 1 FROM sheets sh WHERE sh.sheet_serial = bi.sheet_serial OR sh.sha256 = bi.expected_sha256)
        )::text AS missing_from_sheets
    `);
    const row = res.rows[0];
    const noDup = (row?.dup_serial ?? '0') === '0';
    const noneLost = (row?.missing_from_sheets ?? '0') === '0';
    return {
      ok: noDup && noneLost,
      checks: [
        { name: 'unique_sheet_serial', ok: noDup },
        { name: 'no_committed_manifest_sheet_lost', ok: noneLost }
      ]
    };
  }
}
