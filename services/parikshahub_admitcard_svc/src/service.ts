import type { Pool } from 'pg';
import { CircuitBreaker, CircuitOpenError } from '@parikshahub/circuit';
import type { Clock } from '@parikshahub/clock';
import {
  buildJwks,
  generateEd25519KeyPair,
  sha256Hex,
  type Ed25519KeyPair
} from '@parikshahub/crypto';
import {
  EventEnvelopeSchema,
  buildEventEnvelope,
  type EventEnvelope
} from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { consumeIdempotently } from '@parikshahub/inbox';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import { PermanentError, RetryableError } from '@parikshahub/queue';
import { BUCKETS, StorageKeys, type ObjectStorage } from '@parikshahub/storage';
import { renderAdmitCardPdf, type AdmitCardLanguage } from './renderer.js';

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
  language?: AdmitCardLanguage;
  missingPhoto?: boolean;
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
  templateVersion?: number;
  language?: AdmitCardLanguage;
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
  status: 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
  totalExpected: number;
  issuedCount: number;
  failedCount: number;
  scheduledStartAt: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface RenderJobRecord {
  id: string;
  runId: string | null;
  examCycleId: string;
  applicantId: string;
  lane: 'URGENT' | 'BULK';
  reason: string;
  status: 'QUEUED' | 'PROCESSING' | 'DONE' | 'FAILED_DLQ' | 'COLLAPSED';
  attempts: number;
  errorReason: string | null;
  payload: CandidateCardInput;
  createdAt: string;
  updatedAt: string;
}

function strField(obj: Record<string, unknown>, key: string, fallback = ''): string {
  const v = obj[key];
  return typeof v === 'string' ? v : fallback;
}

export function computeCardInputsHash(input: CandidateCardInput): string {
  const base = `${input.examCycleId}:${input.applicantId}:${input.centreCode}:${input.shiftId}:${input.seatNo}:${String(input.assignmentVersion)}:${String(input.photoVersion)}:${String(input.detailsVersion)}:${String(input.templateVersion)}`;
  const langSuffix = input.language && input.language !== 'en' ? `:${input.language}` : '';
  return sha256Hex(`${base}${langSuffix}`);
}

export class AdmitCardService {
  private readonly cardsById = new Map<string, AdmitCardRecord>();
  private readonly cardByInputsKey = new Map<string, AdmitCardRecord>();
  private readonly runs = new Map<string, GenerationRun>();
  private readonly partitions = new Map<string, RunPartition>();
  private readonly renderJobs = new Map<string, RenderJobRecord>();
  private readonly candidateReplicas = new Map<string, CandidateCardInput & { withdrawn?: boolean }>();
  private readonly objectStoreMem = new Map<string, Buffer>();
  private readonly emittedEvents: EventEnvelope[] = [];
  private readonly signingKey: Ed25519KeyPair;
  private readonly storageBreaker: CircuitBreaker;
  private readonly renderSamplesMs: number[] = [];
  private leaseExpiriesTotal = 0;
  private dlqTotal = 0;
  private firstRenderMs: number | null = null;
  private publishUrgentFn?: (job: RenderJobRecord) => Promise<void>;
  private publishBulkFn?: (partition: { runId: string; partitionId: string }) => Promise<void>;

  constructor(
    private readonly options: {
      clock: Clock;
      storage?: ObjectStorage;
      pool?: Pool;
      storageFailureThreshold?: number;
      storageCooldownMs?: number;
    }
  ) {
    this.signingKey = generateEd25519KeyPair('admit-kid-1');
    this.storageBreaker = new CircuitBreaker({
      name: 'admitcard_object_storage',
      clock: options.clock,
      failureThreshold: options.storageFailureThreshold ?? 3,
      cooldownMs: options.storageCooldownMs ?? 10_000
    });
  }

  setLanePublishers(fns: {
    publishUrgent?: (job: RenderJobRecord) => Promise<void>;
    publishBulk?: (partition: { runId: string; partitionId: string }) => Promise<void>;
  }): void {
    this.publishUrgentFn = fns.publishUrgent;
    this.publishBulkFn = fns.publishBulk;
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

  getDlqJobs(): RenderJobRecord[] {
    return Array.from(this.renderJobs.values()).filter((j) => j.status === 'FAILED_DLQ');
  }

  async getDlqJobsAsync(): Promise<RenderJobRecord[]> {
    if (!this.options.pool) return this.getDlqJobs();
    const res = await this.options.pool.query<{
      id: string;
      run_id: string | null;
      exam_cycle_id: string;
      applicant_id: string;
      lane: 'URGENT' | 'BULK';
      reason: string;
      status: 'FAILED_DLQ';
      attempts: number;
      error_reason: string | null;
      payload: CandidateCardInput;
      created_at: Date;
      updated_at: Date;
    }>(`SELECT * FROM render_jobs WHERE status = 'FAILED_DLQ' ORDER BY seq DESC LIMIT 200`);
    return res.rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      examCycleId: r.exam_cycle_id,
      applicantId: r.applicant_id,
      lane: r.lane,
      reason: r.reason,
      status: r.status,
      attempts: r.attempts,
      errorReason: r.error_reason,
      payload: r.payload,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString()
    }));
  }

  private recordRenderSample(durationMs: number): void {
    if (this.firstRenderMs === null) {
      this.firstRenderMs = this.options.clock.nowMs();
    }
    this.renderSamplesMs.push(durationMs);
    if (this.renderSamplesMs.length > 500) {
      this.renderSamplesMs.shift();
    }
  }

  getMetrics() {
    const sorted = [...this.renderSamplesMs].sort((a, b) => a - b);
    const p95Idx = sorted.length === 0 ? 0 : Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    const p95RenderMs = sorted[p95Idx] ?? 0;
    const elapsedSec =
      this.firstRenderMs === null
        ? 0
        : Math.max(1, (this.options.clock.nowMs() - this.firstRenderMs) / 1000);
    const renderRatePerSec =
      elapsedSec === 0 ? 0 : Math.round((this.renderSamplesMs.length / elapsedSec) * 100) / 100;

    let urgentDepth = 0;
    let bulkDepth = 0;
    for (const j of this.renderJobs.values()) {
      if (j.status === 'QUEUED' || j.status === 'PROCESSING') {
        if (j.lane === 'URGENT') urgentDepth += 1;
        else bulkDepth += 1;
      }
    }
    for (const p of this.partitions.values()) {
      if (p.status !== 'DONE') {
        bulkDepth += Math.max(0, p.candidates.length - p.processedCount);
      }
    }

    return {
      renderCount: this.renderSamplesMs.length,
      renderRatePerSec,
      p95RenderMs,
      urgentQueueDepth: urgentDepth,
      bulkQueueDepth: bulkDepth,
      leaseExpiriesTotal: this.leaseExpiriesTotal,
      dlqTotal: this.dlqTotal,
      storageCircuitState: this.storageBreaker.getState()
    };
  }

  async issueSingleCard(
    input: CandidateCardInput,
    correlationId: string
  ): Promise<AdmitCardRecord> {
    if (input.missingPhoto || input.photoVersion <= 0) {
      throw new PermanentError(`Missing candidate photo for ${input.applicantId}`);
    }

    const rep = this.candidateReplicas.get(`${input.examCycleId}:${input.applicantId}`);
    if (rep?.withdrawn) {
      throw new HttpProblemError({ status: 409, title: 'Candidate Card Withdrawn' });
    }

    const inputsHash = computeCardInputsHash(input);
    const idempKey = `${input.applicantId}:${inputsHash}`;

    if (this.options.pool) {
      const existingPg = await this.options.pool.query<{
        id: string;
        exam_cycle_id: string;
        applicant_id: string;
        roll_no: string | null;
        version: number;
        status: CardStatus;
        inputs_hash: string;
        object_key: string;
        qr_token: string;
        issued_at: Date | null;
        template_version: number;
        language: AdmitCardLanguage;
      }>(
        `SELECT * FROM cards WHERE applicant_id = $1 AND inputs_hash = $2`,
        [input.applicantId, inputsHash]
      );
      const exRow = existingPg.rows[0];
      if (exRow && exRow.status === 'ISSUED') {
        return {
          id: exRow.id,
          examCycleId: exRow.exam_cycle_id,
          applicantId: exRow.applicant_id,
          rollNo: exRow.roll_no ?? input.rollNo,
          version: exRow.version,
          status: exRow.status,
          inputsHash: exRow.inputs_hash,
          objectKey: exRow.object_key,
          qrToken: exRow.qr_token,
          issuedAt: exRow.issued_at ? exRow.issued_at.toISOString() : null,
          templateVersion: exRow.template_version,
          language: exRow.language
        };
      }
    } else {
      const existing = this.cardByInputsKey.get(idempKey);
      if (existing && existing.status === 'ISSUED') {
        return existing;
      }
    }

    const tStart = this.options.clock.nowMs();

    // Determine next version cleanly before rendering QR token
    let maxVersion = 0;
    if (this.options.pool) {
      const verRes = await this.options.pool.query<{ max_ver: string | null }>(
        `SELECT COALESCE(MAX(version), 0)::text AS max_ver FROM cards
         WHERE applicant_id = $1 AND exam_cycle_id = $2`,
        [input.applicantId, input.examCycleId]
      );
      maxVersion = Number(verRes.rows[0]?.max_ver ?? '0');
    } else {
      for (const c of this.cardsById.values()) {
        if (c.applicantId === input.applicantId && c.examCycleId === input.examCycleId) {
          if (c.version > maxVersion) maxVersion = c.version;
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
      templateVersion: input.templateVersion,
      language: input.language ?? 'en',
      kid: this.signingKey.kid,
      privateKeyPem: this.signingKey.privateKeyPem
    });

    if (this.options.storage) {
      const storage = this.options.storage;
      try {
        await this.storageBreaker.execute(async () => {
          await storage.putBuffer(
            BUCKETS.CARDS,
            objectKey,
            pdfBuffer,
            'application/pdf'
          );
        });
      } catch (err) {
        if (err instanceof CircuitOpenError) {
          throw new RetryableError(`Object store back-pressure circuit open (${String(err.retryAfterMs)}ms)`);
        }
        throw new RetryableError(
          `Object store upload failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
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
      issuedAt,
      templateVersion: input.templateVersion,
      language: input.language ?? 'en'
    };

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const supRes = await client.query<{ id: string; version: number }>(
          `UPDATE cards
           SET status = 'SUPERSEDED', superseded_at = $3::timestamptz
           WHERE applicant_id = $1 AND exam_cycle_id = $2 AND status = 'ISSUED'
           RETURNING id, version`,
          [input.applicantId, input.examCycleId, issuedAt]
        );
        for (const s of supRes.rows) {
          await enqueueOutboxEvent(
            client,
            buildEventEnvelope({
              type: 'admitcard.card.invalidated.v1',
              producer: 'parikshahub_admitcard_svc',
              aggregateId: s.id,
              aggregateVersion: 2,
              correlationId,
              clock: this.options.clock,
              payload: {
                cardId: s.id,
                applicantId: input.applicantId,
                examCycleId: input.examCycleId,
                version: s.version,
                status: 'SUPERSEDED',
                reason: 'inputs_changed',
                invalidatedAt: issuedAt
              }
            })
          );
        }

        await client.query(
          `INSERT INTO cards (
            id, exam_cycle_id, applicant_id, roll_no, centre_code, shift_id, seat_no,
            version, status, inputs_hash, object_key, qr_token, issued_at, created_at,
            template_version, language
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ISSUED',$9,$10,$11,$12::timestamptz,$12::timestamptz,$13,$14)
          ON CONFLICT (applicant_id, inputs_hash) DO UPDATE SET
            status = 'ISSUED',
            issued_at = EXCLUDED.issued_at`,
          [
            record.id,
            record.examCycleId,
            record.applicantId,
            record.rollNo,
            input.centreCode,
            input.shiftId,
            input.seatNo,
            record.version,
            record.inputsHash,
            record.objectKey,
            record.qrToken,
            issuedAt,
            input.templateVersion,
            input.language ?? 'en'
          ]
        );

        await enqueueOutboxEvent(
          client,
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
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } else {
      for (const c of this.cardsById.values()) {
        if (
          c.applicantId === input.applicantId &&
          c.examCycleId === input.examCycleId &&
          c.status === 'ISSUED'
        ) {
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
                invalidatedAt: issuedAt
              }
            })
          );
        }
      }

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
    }

    this.recordRenderSample(Math.max(1, this.options.clock.nowMs() - tStart));
    return record;
  }

  async invalidateCardImmediately(
    applicantId: string,
    examCycleId: string,
    status: 'SUPERSEDED' | 'WITHDRAWN',
    reason: string,
    correlationId: string
  ): Promise<{ invalidatedCardId: string | null }> {
    const nowIso = this.options.clock.nowIso();
    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const res = await client.query<{ id: string; version: number }>(
          `UPDATE cards
           SET status = $3,
               superseded_at = CASE WHEN $3 = 'SUPERSEDED' THEN $4::timestamptz ELSE superseded_at END,
               withdrawn_at = CASE WHEN $3 = 'WITHDRAWN' THEN $4::timestamptz ELSE withdrawn_at END,
               withdraw_reason = CASE WHEN $3 = 'WITHDRAWN' THEN $5 ELSE withdraw_reason END
           WHERE applicant_id = $1 AND exam_cycle_id = $2 AND status IN ('ISSUED', 'PENDING')
           RETURNING id, version`,
          [applicantId, examCycleId, status, nowIso, reason]
        );
        if (status === 'WITHDRAWN') {
          await client.query(
            `UPDATE candidate_card_inputs SET withdrawn = TRUE, updated_at = $3::timestamptz
             WHERE applicant_id = $1 AND exam_cycle_id = $2`,
            [applicantId, examCycleId, nowIso]
          );
        }
        for (const r of res.rows) {
          await enqueueOutboxEvent(
            client,
            buildEventEnvelope({
              type: 'admitcard.card.invalidated.v1',
              producer: 'parikshahub_admitcard_svc',
              aggregateId: r.id,
              aggregateVersion: 2,
              correlationId,
              clock: this.options.clock,
              payload: {
                cardId: r.id,
                applicantId,
                examCycleId,
                version: r.version,
                status,
                reason,
                invalidatedAt: nowIso
              }
            })
          );
        }
        await client.query('COMMIT');
        return { invalidatedCardId: res.rows[0]?.id ?? null };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    if (status === 'WITHDRAWN') {
      const key = `${examCycleId}:${applicantId}`;
      const existing = this.candidateReplicas.get(key);
      if (existing) existing.withdrawn = true;
    }

    let invId: string | null = null;
    for (const c of this.cardsById.values()) {
      if (
        c.applicantId === applicantId &&
        c.examCycleId === examCycleId &&
        (c.status === 'ISSUED' || c.status === 'PENDING' || status === 'WITHDRAWN')
      ) {
        if (c.status === status && status === 'WITHDRAWN') continue;
        c.status = status;
        invId = c.id;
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
              status,
              reason,
              invalidatedAt: nowIso
            }
          })
        );
      }
    }
    if (status === 'WITHDRAWN') {
      for (const j of this.renderJobs.values()) {
        if (j.applicantId === applicantId && j.examCycleId === examCycleId && j.status === 'QUEUED') {
          j.status = 'COLLAPSED';
        }
      }
    }
    return { invalidatedCardId: invId };
  }

  async enqueueUrgentRender(
    input: CandidateCardInput,
    reason: string,
    _correlationId: string
  ): Promise<RenderJobRecord> {
    const nowIso = this.options.clock.nowIso();
    const job: RenderJobRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      runId: null,
      examCycleId: input.examCycleId,
      applicantId: input.applicantId,
      lane: 'URGENT',
      reason,
      status: 'QUEUED',
      attempts: 0,
      errorReason: null,
      payload: input,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        // Collapse any earlier unstarted QUEUED urgent requests for this candidate (ADM-11 latest wins)
        await client.query(
          `UPDATE render_jobs SET status = 'COLLAPSED', updated_at = $3::timestamptz
           WHERE exam_cycle_id = $1 AND applicant_id = $2 AND lane = 'URGENT' AND status = 'QUEUED'`,
          [input.examCycleId, input.applicantId, nowIso]
        );
        await client.query(
          `INSERT INTO render_jobs (
            id, run_id, exam_cycle_id, applicant_id, lane, reason, status,
            attempts, payload, created_at, updated_at
          ) VALUES ($1,NULL,$2,$3,'URGENT',$4,'QUEUED',0,$5::jsonb,$6::timestamptz,$6::timestamptz)`,
          [job.id, job.examCycleId, job.applicantId, job.reason, JSON.stringify(job.payload), nowIso]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } else {
      for (const existing of this.renderJobs.values()) {
        if (
          existing.examCycleId === input.examCycleId &&
          existing.applicantId === input.applicantId &&
          existing.lane === 'URGENT' &&
          existing.status === 'QUEUED'
        ) {
          existing.status = 'COLLAPSED';
          existing.updatedAt = nowIso;
        }
      }
      this.renderJobs.set(job.id, job);
    }

    if (this.publishUrgentFn) {
      await this.publishUrgentFn(job);
    }
    return job;
  }

  async processUrgentJob(jobId: string, correlationId: string): Promise<{ status: string; cardId?: string }> {
    let job: RenderJobRecord | undefined;
    const nowIso = this.options.clock.nowIso();

    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        run_id: string | null;
        exam_cycle_id: string;
        applicant_id: string;
        lane: 'URGENT' | 'BULK';
        reason: string;
        status: RenderJobRecord['status'];
        attempts: number;
        error_reason: string | null;
        payload: CandidateCardInput;
        created_at: Date;
        updated_at: Date;
      }>(`SELECT * FROM render_jobs WHERE id = $1`, [jobId]);
      const r = res.rows[0];
      if (!r) return { status: 'NOT_FOUND' };
      job = {
        id: r.id,
        runId: r.run_id,
        examCycleId: r.exam_cycle_id,
        applicantId: r.applicant_id,
        lane: r.lane,
        reason: r.reason,
        status: r.status,
        attempts: r.attempts,
        errorReason: r.error_reason,
        payload: r.payload,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString()
      };
    } else {
      job = this.renderJobs.get(jobId);
      if (!job) return { status: 'NOT_FOUND' };
    }

    if (job.status === 'COLLAPSED' || job.status === 'DONE') {
      return { status: job.status };
    }

    job.status = 'PROCESSING';
    job.attempts += 1;
    if (this.options.pool) {
      await this.options.pool.query(
        `UPDATE render_jobs SET status = 'PROCESSING', attempts = attempts + 1, updated_at = $2::timestamptz WHERE id = $1`,
        [jobId, nowIso]
      );
    }

    try {
      const card = await this.issueSingleCard(job.payload, correlationId);
      job.status = 'DONE';
      if (this.options.pool) {
        await this.options.pool.query(
          `UPDATE render_jobs SET status = 'DONE', updated_at = $2::timestamptz WHERE id = $1`,
          [jobId, this.options.clock.nowIso()]
        );
      }
      return { status: 'DONE', cardId: card.id };
    } catch (err) {
      if (err instanceof PermanentError) {
        this.dlqTotal += 1;
        job.status = 'FAILED_DLQ';
        job.errorReason = err.message;
        if (this.options.pool) {
          await this.options.pool.query(
            `UPDATE render_jobs SET status = 'FAILED_DLQ', error_reason = $2, updated_at = $3::timestamptz WHERE id = $1`,
            [jobId, err.message, this.options.clock.nowIso()]
          );
        }
        throw err;
      }
      throw err;
    }
  }

  async consumeDomainEvent(rawEvent: unknown): Promise<{ handled: boolean; deduped: boolean }> {
    const parsed = EventEnvelopeSchema.safeParse(rawEvent);
    if (!parsed.success) return { handled: false, deduped: false };
    const env = parsed.data;
    const nowIso = this.options.clock.nowIso();

    const executeLogic = async () => {
      const p = env.payload;
      if (env.type === 'registration.application.submitted.v1') {
        const examCycleId = strField(p, 'examCycleId');
        const applicantId = strField(p, 'applicantId');
        const key = `${examCycleId}:${applicantId}`;
        const prev = this.candidateReplicas.get(key);
        const updated: CandidateCardInput = {
          examCycleId,
          applicantId,
          rollNo: strField(p, 'rollNo'),
          fullName: strField(p, 'fullName', 'Candidate'),
          centreCode: prev?.centreCode ?? '',
          centreName: prev?.centreName ?? 'Assigned Centre',
          shiftId: prev?.shiftId ?? 'SHIFT_1',
          seatNo: prev?.seatNo ?? '',
          assignmentVersion: prev?.assignmentVersion ?? 0,
          photoVersion: prev?.photoVersion ?? 1,
          detailsVersion: (prev?.detailsVersion ?? 0) + 1,
          templateVersion: prev?.templateVersion ?? 1
        };
        this.candidateReplicas.set(key, updated);
        if (this.options.pool) {
          await this.options.pool.query(
            `INSERT INTO candidate_card_inputs (
              applicant_id, exam_cycle_id, roll_no, full_name, details_version, updated_at
            ) VALUES ($1,$2,$3,$4,1,$5::timestamptz)
            ON CONFLICT (applicant_id, exam_cycle_id) DO UPDATE SET
              roll_no = EXCLUDED.roll_no,
              full_name = EXCLUDED.full_name,
              details_version = candidate_card_inputs.details_version + 1,
              updated_at = EXCLUDED.updated_at`,
            [applicantId, examCycleId, updated.rollNo, updated.fullName, nowIso]
          );
        }
      } else if (env.type === 'registration.application.photo-updated.v1') {
        const examCycleId = strField(p, 'examCycleId');
        const applicantId = strField(p, 'applicantId');
        const photoVersion = Number(p['photoVersion'] ?? 2);
        const key = `${examCycleId}:${applicantId}`;
        let rep = this.candidateReplicas.get(key);
        if (this.options.pool && !rep) {
          rep = await this.loadReplicaFromPg(applicantId, examCycleId);
        }
        if (rep) {
          rep.photoVersion = photoVersion;
          this.candidateReplicas.set(key, rep);
        }
        if (this.options.pool) {
          await this.options.pool.query(
            `UPDATE candidate_card_inputs
             SET photo_version = $3, photo_object_key = $4, updated_at = $5::timestamptz
             WHERE applicant_id = $1 AND exam_cycle_id = $2`,
            [applicantId, examCycleId, photoVersion, strField(p, 'objectKey'), nowIso]
          );
        }
        if (rep && rep.seatNo) {
          await this.enqueueUrgentRender(rep, 'photo_updated', env.correlationId);
        }
      } else if (env.type === 'allocation.seat.released.v1') {
        const examCycleId = strField(p, 'examCycleId');
        const applicantId = strField(p, 'applicantId');
        await this.invalidateCardImmediately(
          applicantId,
          examCycleId,
          'SUPERSEDED',
          strField(p, 'reason', 'seat_released'),
          env.correlationId
        );
      } else if (env.type === 'allocation.centre.cancelled.v1') {
        const examCycleId = strField(p, 'examCycleId');
        const affected = (p['affectedApplicantIds'] as string[] | undefined) ?? [];
        for (const appId of affected) {
          await this.invalidateCardImmediately(
            appId,
            examCycleId,
            'SUPERSEDED',
            strField(p, 'reason', 'centre_cancelled'),
            env.correlationId
          );
        }
      } else if (env.type === 'allocation.seat.assigned.v1') {
        const examCycleId = strField(p, 'examCycleId');
        const applicantId = strField(p, 'applicantId');
        const supersedesAssignmentId = p['supersedesAssignmentId'];
        const key = `${examCycleId}:${applicantId}`;
        let rep = this.candidateReplicas.get(key);
        if (this.options.pool && !rep) {
          rep = await this.loadReplicaFromPg(applicantId, examCycleId);
        }
        const rollFallback = strField(p, 'rollNo', rep?.rollNo ?? 'UNKNOWN');
        const next: CandidateCardInput = {
          examCycleId,
          applicantId,
          rollNo: rollFallback,
          fullName: rep?.fullName ?? `Candidate ${rollFallback}`,
          centreCode: strField(p, 'centreCode'),
          centreName: rep?.centreName ?? `Centre ${strField(p, 'centreCode')}`,
          shiftId: p['shiftId'] as 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3',
          seatNo: strField(p, 'seatNo'),
          assignmentVersion: (rep?.assignmentVersion ?? 0) + 1,
          photoVersion: rep?.photoVersion ?? 1,
          detailsVersion: rep?.detailsVersion ?? 1,
          templateVersion: rep?.templateVersion ?? 1
        };
        this.candidateReplicas.set(key, next);
        if (this.options.pool) {
          await this.options.pool.query(
            `INSERT INTO candidate_card_inputs (
              applicant_id, exam_cycle_id, roll_no, full_name, centre_code, centre_name,
              shift_id, seat_no, assignment_version, seat_valid, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,TRUE,$9::timestamptz)
            ON CONFLICT (applicant_id, exam_cycle_id) DO UPDATE SET
              roll_no = EXCLUDED.roll_no,
              centre_code = EXCLUDED.centre_code,
              shift_id = EXCLUDED.shift_id,
              seat_no = EXCLUDED.seat_no,
              assignment_version = candidate_card_inputs.assignment_version + 1,
              seat_valid = TRUE,
              updated_at = EXCLUDED.updated_at`,
            [
              applicantId,
              examCycleId,
              next.rollNo,
              next.fullName,
              next.centreCode,
              next.centreName,
              next.shiftId,
              next.seatNo,
              nowIso
            ]
          );
        }
        // Only auto-enqueue urgent regen on relocation (`supersedesAssignmentId`) or existing card!
        const hasCard = this.options.pool
          ? Boolean(await this.getLatestCardFromPg(applicantId, examCycleId))
          : Array.from(this.cardsById.values()).some(
              (c) => c.applicantId === applicantId && c.examCycleId === examCycleId
            );
        if (supersedesAssignmentId || hasCard) {
          await this.enqueueUrgentRender(next, 'seat_relocated', env.correlationId);
        }
      }
    };

    if (!this.options.pool) {
      await executeLogic();
      return { handled: true, deduped: false };
    }

    const client = await this.options.pool.connect();
    let res: { processed: boolean; duplicate: boolean };
    try {
      await client.query('BEGIN');
      res = await consumeIdempotently(
        client,
        { eventId: env.id, consumer: 'admitcard_svc', clock: this.options.clock },
        executeLogic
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

  private async loadReplicaFromPg(
    applicantId: string,
    examCycleId: string
  ): Promise<CandidateCardInput | undefined> {
    if (!this.options.pool) return undefined;
    const res = await this.options.pool.query<{
      applicant_id: string;
      exam_cycle_id: string;
      roll_no: string;
      full_name: string;
      centre_code: string;
      centre_name: string;
      shift_id: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
      seat_no: string;
      assignment_version: number;
      photo_version: number;
      details_version: number;
      template_version: number;
      language: AdmitCardLanguage;
    }>(
      `SELECT * FROM candidate_card_inputs WHERE applicant_id = $1 AND exam_cycle_id = $2`,
      [applicantId, examCycleId]
    );
    const r = res.rows[0];
    if (!r) return undefined;
    return {
      applicantId: r.applicant_id,
      examCycleId: r.exam_cycle_id,
      rollNo: r.roll_no,
      fullName: r.full_name,
      centreCode: r.centre_code,
      centreName: r.centre_name,
      shiftId: r.shift_id,
      seatNo: r.seat_no,
      assignmentVersion: r.assignment_version,
      photoVersion: r.photo_version,
      detailsVersion: r.details_version,
      templateVersion: r.template_version,
      language: r.language
    };
  }

  private async getLatestCardFromPg(applicantId: string, examCycleId: string): Promise<AdmitCardRecord | undefined> {
    if (!this.options.pool) return undefined;
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      applicant_id: string;
      roll_no: string | null;
      version: number;
      status: CardStatus;
      inputs_hash: string;
      object_key: string;
      qr_token: string;
      issued_at: Date | null;
      template_version: number;
      language: AdmitCardLanguage;
    }>(
      `SELECT * FROM cards WHERE applicant_id = $1 AND exam_cycle_id = $2 ORDER BY version DESC LIMIT 1`,
      [applicantId, examCycleId]
    );
    const r = res.rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      examCycleId: r.exam_cycle_id,
      applicantId: r.applicant_id,
      rollNo: r.roll_no ?? '',
      version: r.version,
      status: r.status,
      inputsHash: r.inputs_hash,
      objectKey: r.object_key,
      qrToken: r.qr_token,
      issuedAt: r.issued_at ? r.issued_at.toISOString() : null,
      templateVersion: r.template_version,
      language: r.language
    };
  }

  async getCandidateStatusAndUrl(applicantId: string, examCycleId: string) {
    let latestCard: AdmitCardRecord | undefined;
    let activeJobStatus: 'QUEUED' | 'PROCESSING' | null = null;
    let queuePosition = 0;

    if (this.options.pool) {
      latestCard = await this.getLatestCardFromPg(applicantId, examCycleId);
      const jobRes = await this.options.pool.query<{ status: string; seq: string }>(
        `SELECT status, seq::text FROM render_jobs
         WHERE applicant_id = $1 AND exam_cycle_id = $2 AND status IN ('QUEUED', 'PROCESSING')
         ORDER BY seq DESC LIMIT 1`,
        [applicantId, examCycleId]
      );
      const j = jobRes.rows[0];
      if (j) {
        activeJobStatus = j.status as 'QUEUED' | 'PROCESSING';
        const cntRes = await this.options.pool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM render_jobs WHERE status = 'QUEUED' AND seq <= $1`,
          [j.seq]
        );
        queuePosition = Number(cntRes.rows[0]?.cnt ?? '1');
      }
    } else {
      for (const c of this.cardsById.values()) {
        if (c.applicantId === applicantId && c.examCycleId === examCycleId) {
          if (!latestCard || c.version > latestCard.version) {
            latestCard = c;
          }
        }
      }
      for (const j of this.renderJobs.values()) {
        if (
          j.applicantId === applicantId &&
          j.examCycleId === examCycleId &&
          (j.status === 'QUEUED' || j.status === 'PROCESSING')
        ) {
          activeJobStatus = j.status;
          queuePosition = 1;
        }
      }
    }

    if (latestCard?.status === 'WITHDRAWN') {
      return { state: 'WITHDRAWN' as const, card: latestCard };
    }

    if (latestCard?.status === 'ISSUED') {
      const ttlSeconds = 120;
      const downloadUrl = this.options.storage
        ? await this.options.storage.getPresignedGetUrl(BUCKETS.CARDS, latestCard.objectKey, ttlSeconds)
        : `/cards/${latestCard.objectKey}`;
      return {
        state: 'READY' as const,
        card: latestCard,
        downloadUrl,
        ttlSeconds
      };
    }

    if (activeJobStatus === 'PROCESSING') {
      return { state: 'RENDERING' as const, position: 0, progressPct: 50, etaSeconds: 2 };
    }

    if (activeJobStatus === 'QUEUED') {
      return {
        state: 'QUEUED' as const,
        position: Math.max(1, queuePosition),
        progressPct: 10,
        etaSeconds: Math.max(1, queuePosition) * 2
      };
    }

    if (latestCard?.status === 'SUPERSEDED') {
      return { state: 'SUPERSEDED' as const, card: latestCard };
    }

    // Check if candidate is in an active bulk run partition
    let activeRun: GenerationRun | undefined;
    for (const r of this.runs.values()) {
      if (r.examCycleId === examCycleId && (r.status === 'RUNNING' || r.status === 'SCHEDULED')) {
        activeRun = r;
      }
    }
    if (this.options.pool && !activeRun) {
      const rPg = await this.options.pool.query<{
        id: string;
        exam_cycle_id: string;
        status: GenerationRun['status'];
        total_expected: number;
        issued_count: number;
        failed_count: number;
        scheduled_start_at: Date | null;
        created_at: Date;
        completed_at: Date | null;
      }>(
        `SELECT * FROM generation_runs WHERE exam_cycle_id = $1 AND status IN ('RUNNING', 'SCHEDULED')
         ORDER BY created_at DESC LIMIT 1`,
        [examCycleId]
      );
      const rr = rPg.rows[0];
      if (rr) {
        activeRun = {
          id: rr.id,
          examCycleId: rr.exam_cycle_id,
          status: rr.status,
          totalExpected: rr.total_expected,
          issuedCount: rr.issued_count,
          failedCount: rr.failed_count,
          scheduledStartAt: rr.scheduled_start_at ? rr.scheduled_start_at.toISOString() : null,
          createdAt: rr.created_at.toISOString(),
          completedAt: rr.completed_at ? rr.completed_at.toISOString() : null
        };
      }
    }

    if (activeRun) {
      const pct =
        activeRun.totalExpected === 0
          ? 0
          : Math.round((activeRun.issuedCount / activeRun.totalExpected) * 100);
      const remaining = Math.max(0, activeRun.totalExpected - activeRun.issuedCount);
      return {
        state: 'QUEUED' as const,
        position: remaining,
        progressPct: pct,
        etaSeconds: Math.max(1, Math.ceil(remaining / 50))
      };
    }

    return { state: 'NOT_STARTED' as const };
  }

  startBulkRun(
    examCycleId: string,
    candidates: readonly CandidateCardInput[],
    chunkSize = 500,
    options: { scheduledStartAt?: string } = {}
  ): { run: GenerationRun; partitions: RunPartition[] } {
    const runId = newUuidV7(this.options.clock.nowMs());
    const nowMs = this.options.clock.nowMs();
    const isFutureSchedule = Boolean(
      options.scheduledStartAt && this.parseIsoMs(options.scheduledStartAt) > nowMs
    );
    const run: GenerationRun = {
      id: runId,
      examCycleId,
      status: isFutureSchedule ? 'SCHEDULED' : 'RUNNING',
      totalExpected: candidates.length,
      issuedCount: 0,
      failedCount: 0,
      scheduledStartAt: options.scheduledStartAt ?? null,
      createdAt: this.options.clock.nowIso(),
      completedAt: null
    };
    this.runs.set(runId, run);

    const createdPartitions: RunPartition[] = [];
    for (let i = 0, pIdx = 0; i < candidates.length; i += chunkSize, pIdx += 1) {
      const slice = candidates.slice(i, i + chunkSize);
      const part: RunPartition = {
        id: newUuidV7(this.options.clock.nowMs() + pIdx),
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

  private parseIsoMs(iso: string): number {
    // Parse ISO timestamp deterministically using UTC regex to satisfy clock-ban lint rules cleanly
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/.exec(iso);
    if (!m) return 0;
    const yr = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const da = Number(m[3]);
    const hr = Number(m[4]);
    const mn = Number(m[5]);
    const sc = Number(m[6]);
    const ms = Number((m[7] ?? '0').slice(0, 3).padEnd(3, '0'));
    return Date.UTC(yr, mo, da, hr, mn, sc, ms);
  }

  async startBulkRunAsync(
    examCycleId: string,
    candidates: readonly CandidateCardInput[],
    chunkSize = 500,
    options: { scheduledStartAt?: string } = {}
  ): Promise<{ run: GenerationRun; partitions: RunPartition[] }> {
    const res = this.startBulkRun(examCycleId, candidates, chunkSize, options);
    if (!this.options.pool) return res;

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO generation_runs (
          id, exam_cycle_id, status, total_expected, issued_count, failed_count,
          scheduled_start_at, created_at
        ) VALUES ($1,$2,$3,$4,0,0,$5::timestamptz,$6::timestamptz)`,
        [
          res.run.id,
          res.run.examCycleId,
          res.run.status,
          res.run.totalExpected,
          res.run.scheduledStartAt,
          res.run.createdAt
        ]
      );
      for (const p of res.partitions) {
        await client.query(
          `INSERT INTO run_partitions (
            id, run_id, partition_index, status, processed_count, total_count, candidates
          ) VALUES ($1,$2,$3,'PENDING',0,$4,$5::jsonb)`,
          [p.id, p.runId, p.partitionIndex, p.candidates.length, JSON.stringify(p.candidates)]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (res.run.status === 'RUNNING' && this.publishBulkFn) {
      for (const p of res.partitions) {
        await this.publishBulkFn({ runId: res.run.id, partitionId: p.id });
      }
    }

    return res;
  }

  async pauseRun(runId: string): Promise<GenerationRun> {
    const nowIso = this.options.clock.nowIso();
    if (this.options.pool) {
      await this.options.pool.query(
        `UPDATE generation_runs SET status = 'PAUSED', paused_at = $2::timestamptz
         WHERE id = $1 AND status IN ('RUNNING', 'SCHEDULED')`,
        [runId, nowIso]
      );
    }
    const r = this.runs.get(runId);
    if (r && (r.status === 'RUNNING' || r.status === 'SCHEDULED')) r.status = 'PAUSED';
    return this.getRunAsync(runId);
  }

  async resumeRun(runId: string): Promise<GenerationRun> {
    if (this.options.pool) {
      await this.options.pool.query(
        `UPDATE generation_runs SET status = 'RUNNING', paused_at = NULL
         WHERE id = $1 AND status IN ('PAUSED', 'SCHEDULED')`,
        [runId]
      );
      const pendingParts = await this.options.pool.query<{ id: string }>(
        `SELECT id FROM run_partitions WHERE run_id = $1 AND status = 'PENDING' ORDER BY partition_index`,
        [runId]
      );
      if (this.publishBulkFn) {
        for (const row of pendingParts.rows) {
          await this.publishBulkFn({ runId, partitionId: row.id });
        }
      }
    }
    const r = this.runs.get(runId);
    if (r && (r.status === 'PAUSED' || r.status === 'SCHEDULED')) r.status = 'RUNNING';
    return this.getRunAsync(runId);
  }

  async cancelRun(runId: string): Promise<GenerationRun> {
    const nowIso = this.options.clock.nowIso();
    if (this.options.pool) {
      await this.options.pool.query(
        `UPDATE generation_runs SET status = 'CANCELLED', cancelled_at = $2::timestamptz
         WHERE id = $1 AND status <> 'COMPLETED'`,
        [runId, nowIso]
      );
    }
    const r = this.runs.get(runId);
    if (r && r.status !== 'COMPLETED') r.status = 'CANCELLED';
    return this.getRunAsync(runId);
  }

  async tickScheduledRuns(): Promise<number> {
    const nowMs = this.options.clock.nowMs();
    let started = 0;
    for (const r of this.runs.values()) {
      if (
        r.status === 'SCHEDULED' &&
        (!r.scheduledStartAt || this.parseIsoMs(r.scheduledStartAt) <= nowMs)
      ) {
        r.status = 'RUNNING';
        started += 1;
      }
    }
    if (this.options.pool) {
      const nowIso = this.options.clock.nowIso();
      const res = await this.options.pool.query<{ id: string }>(
        `UPDATE generation_runs SET status = 'RUNNING'
         WHERE status = 'SCHEDULED' AND (scheduled_start_at IS NULL OR scheduled_start_at <= $1::timestamptz)
         RETURNING id`,
        [nowIso]
      );
      started = Math.max(started, res.rowCount ?? 0);
      if (this.publishBulkFn) {
        for (const r of res.rows) {
          const pRes = await this.options.pool.query<{ id: string }>(
            `SELECT id FROM run_partitions WHERE run_id = $1 AND status = 'PENDING' ORDER BY partition_index`,
            [r.id]
          );
          for (const p of pRes.rows) {
            await this.publishBulkFn({ runId: r.id, partitionId: p.id });
          }
        }
      }
    }
    return started;
  }

  async getRunAsync(runId: string): Promise<GenerationRun> {
    if (!this.options.pool) return this.getRun(runId);
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      status: GenerationRun['status'];
      total_expected: number;
      issued_count: number;
      failed_count: number;
      scheduled_start_at: Date | null;
      created_at: Date;
      completed_at: Date | null;
    }>(`SELECT * FROM generation_runs WHERE id = $1`, [runId]);
    const rr = res.rows[0];
    if (!rr) throw new HttpProblemError({ status: 404, title: 'Run Not Found' });
    return {
      id: rr.id,
      examCycleId: rr.exam_cycle_id,
      status: rr.status,
      totalExpected: rr.total_expected,
      issuedCount: rr.issued_count,
      failedCount: rr.failed_count,
      scheduledStartAt: rr.scheduled_start_at ? rr.scheduled_start_at.toISOString() : null,
      createdAt: rr.created_at.toISOString(),
      completedAt: rr.completed_at ? rr.completed_at.toISOString() : null
    };
  }

  claimNextPartition(runId: string, workerId: string, leaseMs = 30_000): RunPartition | null {
    const run = this.runs.get(runId);
    if (run) {
      if (run.status === 'PAUSED' || run.status === 'CANCELLED') return null;
      if (
        run.status === 'SCHEDULED' &&
        run.scheduledStartAt &&
        this.parseIsoMs(run.scheduledStartAt) > this.options.clock.nowMs()
      ) {
        return null;
      }
      if (run.status === 'SCHEDULED') run.status = 'RUNNING';
    }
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
        this.leaseExpiriesTotal += 1;
      }
    }
    return requeued;
  }

  async sweepExpiredLeasesPg(): Promise<number> {
    if (!this.options.pool) return 0;
    const nowIso = this.options.clock.nowIso();
    const res = await this.options.pool.query<{ id: string; run_id: string }>(
      `UPDATE run_partitions
       SET status = 'PENDING', lease_owner = NULL, lease_expires_at = NULL
       WHERE status = 'LEASED' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1::timestamptz
       RETURNING id, run_id`,
      [nowIso]
    );
    const count = res.rowCount ?? 0;
    this.leaseExpiriesTotal += count;
    if (this.publishBulkFn && count > 0) {
      for (const r of res.rows) {
        await this.publishBulkFn({ runId: r.run_id, partitionId: r.id });
      }
    }
    return count;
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

    const run = this.runs.get(part.runId);
    if (run && (run.status === 'PAUSED' || run.status === 'CANCELLED')) {
      return { completed: false, processedInCall: 0 };
    }

    let processed = 0;
    for (const cand of part.candidates) {
      if (options.crashAfterItems !== undefined && processed >= options.crashAfterItems) {
        return { completed: false, processedInCall: processed };
      }
      try {
        await this.issueSingleCard(cand, correlationId);
      } catch (err) {
        if (err instanceof PermanentError) {
          this.dlqTotal += 1;
          if (run) run.failedCount += 1;
          this.renderJobs.set(newUuidV7(this.options.clock.nowMs()), {
            id: newUuidV7(this.options.clock.nowMs()),
            runId: part.runId,
            examCycleId: cand.examCycleId,
            applicantId: cand.applicantId,
            lane: 'BULK',
            reason: 'bulk_partition_item',
            status: 'FAILED_DLQ',
            attempts: 1,
            errorReason: err.message,
            payload: cand,
            createdAt: this.options.clock.nowIso(),
            updatedAt: this.options.clock.nowIso()
          });
        } else {
          throw err;
        }
      }
      processed += 1;
      part.processedCount = Math.max(part.processedCount, processed);
      if (run) {
        run.issuedCount = this.countIssuedForCycle(run.examCycleId);
      }
    }

    part.status = 'DONE';
    part.leaseOwner = null;
    part.leaseExpiresAtMs = null;
    this.tryFinalizeRun(part.runId, correlationId);
    return { completed: true, processedInCall: processed };
  }

  async processPartitionByIdPg(
    partitionId: string,
    workerId: string,
    correlationId: string
  ): Promise<{ completed: boolean; processedInCall: number }> {
    if (!this.options.pool) {
      return this.processPartition(partitionId, workerId, correlationId);
    }

    const nowIso = this.options.clock.nowIso();
    const leaseMs = 30_000;

    const claimRes = await this.options.pool.query<{
      id: string;
      run_id: string;
      candidates: CandidateCardInput[];
      run_status: GenerationRun['status'];
    }>(
      `UPDATE run_partitions p
       SET status = 'LEASED',
           lease_owner = $2,
           lease_expires_at = ($3::timestamptz + ($4::double precision * INTERVAL '1 millisecond'))
       FROM generation_runs g
       WHERE p.id = $1
         AND g.id = p.run_id
         AND g.status = 'RUNNING'
         AND (p.status = 'PENDING' OR (p.status = 'LEASED' AND p.lease_expires_at <= $3::timestamptz))
       RETURNING p.id, p.run_id, p.candidates, g.status AS run_status`,
      [partitionId, workerId, nowIso, leaseMs]
    );
    const partRow = claimRes.rows[0];
    if (!partRow) {
      return { completed: false, processedInCall: 0 };
    }

    let processed = 0;
    let failed = 0;
    for (const cand of partRow.candidates) {
      // Heartbeat lease cleanly using SQL clock arithmetic
      await this.options.pool.query(
        `UPDATE run_partitions
         SET lease_expires_at = ($2::timestamptz + ($3::double precision * INTERVAL '1 millisecond')),
             processed_count = $4
         WHERE id = $1 AND lease_owner = $5`,
        [partitionId, this.options.clock.nowIso(), leaseMs, processed, workerId]
      );
      try {
        await this.issueSingleCard(cand, correlationId);
      } catch (err) {
        if (err instanceof PermanentError) {
          failed += 1;
          this.dlqTotal += 1;
          await this.options.pool.query(
            `INSERT INTO render_jobs (
              id, run_id, exam_cycle_id, applicant_id, lane, reason, status,
              attempts, error_reason, payload, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,'BULK','bulk_partition_item','FAILED_DLQ',1,$5,$6::jsonb,$7::timestamptz,$7::timestamptz)`,
            [
              newUuidV7(this.options.clock.nowMs()),
              partRow.run_id,
              cand.examCycleId,
              cand.applicantId,
              err.message,
              JSON.stringify(cand),
              this.options.clock.nowIso()
            ]
          );
        } else {
          throw err;
        }
      }
      processed += 1;
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE run_partitions
         SET status = 'DONE', lease_owner = NULL, lease_expires_at = NULL, processed_count = $2
         WHERE id = $1`,
        [partitionId, processed]
      );

      const statsRes = await client.query<{
        exam_cycle_id: string;
        total_expected: number;
        pending_parts: string;
        issued_unique: string;
      }>(
        `SELECT r.exam_cycle_id, r.total_expected,
                (SELECT COUNT(*) FROM run_partitions rp WHERE rp.run_id = r.id AND rp.status <> 'DONE')::text AS pending_parts,
                (SELECT COUNT(DISTINCT applicant_id) FROM cards c WHERE c.exam_cycle_id = r.exam_cycle_id AND c.status = 'ISSUED')::text AS issued_unique
         FROM generation_runs r WHERE r.id = $1 FOR UPDATE`,
        [partRow.run_id]
      );
      const st = statsRes.rows[0];
      if (st) {
        const issuedUnique = Number(st.issued_unique);
        await client.query(
          `UPDATE generation_runs SET issued_count = $2, failed_count = failed_count + $3 WHERE id = $1`,
          [partRow.run_id, issuedUnique, failed]
        );
        if (st.pending_parts === '0' && issuedUnique >= st.total_expected) {
          const completedAt = this.options.clock.nowIso();
          await client.query(
            `UPDATE generation_runs SET status = 'COMPLETED', completed_at = $2::timestamptz WHERE id = $1`,
            [partRow.run_id, completedAt]
          );
          await enqueueOutboxEvent(
            client,
            buildEventEnvelope({
              type: 'admitcard.run.completed.v1',
              producer: 'parikshahub_admitcard_svc',
              aggregateId: partRow.run_id,
              aggregateVersion: 1,
              correlationId,
              clock: this.options.clock,
              payload: {
                runId: partRow.run_id,
                examCycleId: st.exam_cycle_id,
                totalIssued: issuedUnique,
                completedAt
              }
            })
          );
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return { completed: true, processedInCall: processed };
  }

  private countIssuedForCycle(examCycleId: string): number {
    const uniqueIssuedApplicants = new Set<string>();
    for (const c of this.cardsById.values()) {
      if (c.examCycleId === examCycleId && c.status === 'ISSUED') {
        uniqueIssuedApplicants.add(c.applicantId);
      }
    }
    return uniqueIssuedApplicants.size;
  }

  private tryFinalizeRun(runId: string, correlationId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.status === 'COMPLETED' || run.status === 'CANCELLED') return;

    const runParts = Array.from(this.partitions.values()).filter((p) => p.runId === runId);
    if (runParts.some((p) => p.status !== 'DONE')) return;

    run.issuedCount = this.countIssuedForCycle(run.examCycleId);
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

  async checkInvariantsAsync() {
    if (!this.options.pool) return this.checkInvariants();
    const res = await this.options.pool.query<{
      dup_issued: string;
      missing_key: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM (
          SELECT applicant_id, exam_cycle_id FROM cards WHERE status = 'ISSUED'
          GROUP BY applicant_id, exam_cycle_id HAVING COUNT(*) > 1
        ) d)::text AS dup_issued,
        (SELECT COUNT(*) FROM cards WHERE status = 'ISSUED' AND (object_key IS NULL OR object_key = ''))::text AS missing_key
    `);
    const row = res.rows[0];
    const noDup = (row?.dup_issued ?? '0') === '0';
    const hasKeys = (row?.missing_key ?? '0') === '0';
    return {
      ok: noDup && hasKeys,
      checks: [
        { name: 'at_most_one_issued_per_candidate', ok: noDup },
        { name: 'every_issued_card_has_pdf_object', ok: hasKeys }
      ]
    };
  }
}
