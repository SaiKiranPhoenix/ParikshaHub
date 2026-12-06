import type { Pool, PoolClient } from 'pg';
import type { Clock } from '@parikshahub/clock';
import type { ExamConfigWindowDto, ObjectionLineSchema } from '@parikshahub/contracts';
import { sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { consumeIdempotently } from '@parikshahub/inbox';
import {
  EXAM_FEE_PAISE,
  OBJECTION_FEE_PAISE,
  ZERO_PAISE,
  addPaise,
  assertLedgerBalanced,
  type LedgerPosting,
  type Paise
} from '@parikshahub/money';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import type { z } from 'zod';
import type { GatewaySettlementReport, PaymentGatewayAdapter } from './gateway.js';

export type PaymentStatus = 'CREATED' | 'PENDING' | 'SUCCESS' | 'FAILED' | 'EXPIRED';
export type PaymentPurpose = 'EXAM_FEE' | 'OBJECTION_FEE';
export type RefundStatus = 'REFUND_PENDING' | 'REFUNDED';

export interface PaymentAttemptRecord {
  id: string;
  applicantId: string;
  applicationId: string | null;
  examCycleId: string;
  purpose: PaymentPurpose;
  merchantOrderId: string;
  amountPaise: Paise;
  status: PaymentStatus;
  gatewayOrderId: string | null;
  gatewayTxnId: string | null;
  mismatchRecorded: boolean;
  mismatchDetail: string | null;
  settledAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ObjectionFeeLineRecord {
  objectionFeeLineId: string;
  paymentAttemptId: string;
  applicantId: string;
  examCycleId: string;
  shiftId: z.infer<typeof ObjectionLineSchema>['shiftId'];
  questionNo: number;
  claimedAnswer: z.infer<typeof ObjectionLineSchema>['claimedAnswer'];
  amountPaise: Paise;
  createdAt: string;
}

export interface RefundRecord {
  id: string;
  paymentAttemptId: string;
  objectionFeeLineId: string | null;
  applicantId: string;
  examCycleId: string;
  purpose: PaymentPurpose;
  refundReference: string;
  gatewayTxnId: string;
  amountPaise: Paise;
  reason: string;
  status: RefundStatus;
  gatewayRefundId: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  refundedAt: string | null;
}

export interface LedgerEntryRecord {
  id: string;
  txnId: string;
  idempotencyKey: string;
  account: string;
  direction: 'DEBIT' | 'CREDIT';
  amountPaise: Paise;
  createdAt: string;
}

export interface PaymentAlertRecord {
  id: string;
  alertType: string;
  paymentAttemptId: string | null;
  merchantOrderId: string | null;
  gatewayTxnId: string | null;
  detail: string;
  resolved: boolean;
  createdAt: string;
}

export interface CallbackPayload {
  gatewayEventId: string;
  merchantOrderId: string;
  gatewayTxnId: string;
  status: 'SUCCESS' | 'FAILED';
  amountPaise: number;
  occurredAt: string;
}

interface PaymentAttemptRow {
  id: string;
  applicant_id: string;
  application_id: string | null;
  exam_cycle_id: string;
  purpose: PaymentPurpose;
  merchant_order_id: string;
  amount_paise: number;
  status: PaymentStatus;
  gateway_order_id: string | null;
  gateway_txn_id: string | null;
  mismatch_recorded: boolean;
  mismatch_detail: string | null;
  settled_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

const ATTEMPT_SELECT = `
  SELECT id, applicant_id, application_id, exam_cycle_id, purpose, merchant_order_id,
         amount_paise, status, gateway_order_id, gateway_txn_id,
         mismatch_recorded, mismatch_detail, settled_at::text, version,
         created_at::text, updated_at::text
  FROM payment_attempts`;

export class PaymentsService {
  private readonly attemptsById = new Map<string, PaymentAttemptRecord>();
  private readonly attemptIdByOrder = new Map<string, string>();
  private readonly linesByAttemptId = new Map<string, ObjectionFeeLineRecord[]>();
  private readonly linesById = new Map<string, ObjectionFeeLineRecord>();
  private readonly refundsById = new Map<string, RefundRecord>();
  private readonly refundByLineId = new Map<string, string>();
  private readonly refundByRef = new Map<string, string>();
  private readonly rawEvents = new Map<
    string,
    { id: string; rawBody: string; payload: CallbackPayload; processed: boolean }
  >();
  private readonly alerts: PaymentAlertRecord[] = [];
  private readonly settledKeys = new Set<string>();
  private readonly settlingCycleKeys = new Set<string>();
  private readonly seenBrokerEvents = new Set<string>();
  private readonly ledger: LedgerEntryRecord[] = [];
  private readonly emittedEvents: EventEnvelope[] = [];
  private objectionCloseAtMs: number | null;
  private enqueueCallback?: (msg: {
    eventId: string;
    rawBody: string;
    payload: CallbackPayload;
    correlationId: string;
  }) => Promise<void>;

  constructor(
    private readonly options: {
      clock: Clock;
      gateway: PaymentGatewayAdapter;
      pool?: Pool;
      objectionCloseAtMs?: number | null;
    }
  ) {
    this.objectionCloseAtMs = options.objectionCloseAtMs ?? null;
  }

  setCallbackQueuePublisher(
    fn: (msg: {
      eventId: string;
      rawBody: string;
      payload: CallbackPayload;
      correlationId: string;
    }) => Promise<void>
  ): void {
    this.enqueueCallback = fn;
  }

  setObjectionCloseAtMs(ms: number | null): void {
    this.objectionCloseAtMs = ms;
  }

  applyExamConfigWindow(cfg: z.infer<typeof ExamConfigWindowDto>): void {
    this.objectionCloseAtMs = Date.parse(cfg.objectionCloseAt);
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getLedger(): readonly LedgerEntryRecord[] {
    return this.ledger;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getAlerts(): readonly PaymentAlertRecord[] {
    return this.alerts;
  }

  getRefunds(): RefundRecord[] {
    return Array.from(this.refundsById.values());
  }

  getObjectionLines(attemptId: string): ObjectionFeeLineRecord[] {
    return [...(this.linesByAttemptId.get(attemptId) ?? [])];
  }

  private hydrateAttemptRow(row: PaymentAttemptRow): PaymentAttemptRecord {
    const rec: PaymentAttemptRecord = {
      id: row.id,
      applicantId: row.applicant_id,
      applicationId: row.application_id,
      examCycleId: row.exam_cycle_id,
      purpose: row.purpose,
      merchantOrderId: row.merchant_order_id,
      amountPaise: row.amount_paise as Paise,
      status: row.status,
      gatewayOrderId: row.gateway_order_id,
      gatewayTxnId: row.gateway_txn_id,
      mismatchRecorded: row.mismatch_recorded,
      mismatchDetail: row.mismatch_detail,
      settledAt: row.settled_at,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
    this.attemptsById.set(rec.id, rec);
    this.attemptIdByOrder.set(rec.merchantOrderId, rec.id);
    return rec;
  }

  getAttempt(attemptId: string): PaymentAttemptRecord {
    const rec = this.attemptsById.get(attemptId);
    if (!rec) throw new HttpProblemError({ status: 404, title: 'Payment Attempt Not Found' });
    return rec;
  }

  async getAttemptAsync(attemptId: string): Promise<PaymentAttemptRecord> {
    if (this.options.pool) {
      const res = await this.options.pool.query<PaymentAttemptRow>(
        `${ATTEMPT_SELECT} WHERE id = $1 LIMIT 1`,
        [attemptId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new HttpProblemError({ status: 404, title: 'Payment Attempt Not Found' });
      }
      return this.hydrateAttemptRow(row);
    }
    return this.getAttempt(attemptId);
  }

  private async getAttemptByOrderAsync(merchantOrderId: string): Promise<PaymentAttemptRecord> {
    if (this.options.pool) {
      const res = await this.options.pool.query<PaymentAttemptRow>(
        `${ATTEMPT_SELECT} WHERE merchant_order_id = $1 LIMIT 1`,
        [merchantOrderId]
      );
      const row = res.rows[0];
      if (!row) {
        throw new HttpProblemError({ status: 404, title: 'Order Not Found' });
      }
      return this.hydrateAttemptRow(row);
    }
    const id = this.attemptIdByOrder.get(merchantOrderId);
    if (!id) {
      throw new HttpProblemError({ status: 404, title: 'Order Not Found' });
    }
    return this.getAttempt(id);
  }

  async initiateExamFee(
    params: {
      applicantId: string;
      applicationId: string;
      examCycleId: string;
      waived?: boolean;
    },
    correlationId: string
  ): Promise<{ attempt: PaymentAttemptRecord; gatewayTimedOut: boolean }> {
    const cycleKey = `${params.applicantId}:${params.examCycleId}:EXAM_FEE`;

    if (this.options.pool) {
      const existingRes = await this.options.pool.query<PaymentAttemptRow>(
        `${ATTEMPT_SELECT}
         WHERE applicant_id = $1 AND exam_cycle_id = $2 AND purpose = 'EXAM_FEE'
         ORDER BY created_at DESC`,
        [params.applicantId, params.examCycleId]
      );
      for (const row of existingRes.rows) {
        const rec = this.hydrateAttemptRow(row);
        if (rec.status === 'SUCCESS') {
          return { attempt: rec, gatewayTimedOut: false };
        }
        if (rec.status === 'CREATED' || rec.status === 'PENDING') {
          const reconciled = await this.reconcileAttempt(rec, correlationId);
          return { attempt: reconciled, gatewayTimedOut: false };
        }
      }
    } else {
      for (const existing of this.attemptsById.values()) {
        if (
          existing.applicantId === params.applicantId &&
          existing.examCycleId === params.examCycleId &&
          existing.purpose === 'EXAM_FEE'
        ) {
          if (existing.status === 'SUCCESS') {
            return { attempt: existing, gatewayTimedOut: false };
          }
          if (existing.status === 'CREATED' || existing.status === 'PENDING') {
            const reconciled = await this.reconcileAttempt(existing, correlationId);
            return { attempt: reconciled, gatewayTimedOut: false };
          }
        }
      }
    }

    const nowMs = this.options.clock.nowMs();
    const nowIso = this.options.clock.nowIso();
    const id = newUuidV7(nowMs);
    const amountPaise = params.waived ? ZERO_PAISE : EXAM_FEE_PAISE;
    const merchantOrderId = `ORD_${id.replace(/-/g, '').slice(0, 18)}`;

    const attempt: PaymentAttemptRecord = {
      id,
      applicantId: params.applicantId,
      applicationId: params.applicationId,
      examCycleId: params.examCycleId,
      purpose: 'EXAM_FEE',
      merchantOrderId,
      amountPaise,
      status: 'CREATED',
      gatewayOrderId: null,
      gatewayTxnId: null,
      mismatchRecorded: false,
      mismatchDetail: null,
      settledAt: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO payment_attempts (
            id, applicant_id, application_id, exam_cycle_id, purpose, merchant_order_id,
            amount_paise, status, version, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::timestamptz)`,
          [
            attempt.id,
            attempt.applicantId,
            attempt.applicationId,
            attempt.examCycleId,
            attempt.purpose,
            attempt.merchantOrderId,
            attempt.amountPaise,
            attempt.status,
            attempt.version,
            attempt.createdAt,
            attempt.updatedAt
          ]
        );
        await client.query(
          `INSERT INTO payables (
            id, applicant_id, application_id, exam_cycle_id, purpose, amount_paise,
            status, payment_attempt_id, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,'EXAM_FEE',$5,'OPEN',$6,$7::timestamptz,$7::timestamptz)
          ON CONFLICT (applicant_id, exam_cycle_id) WHERE purpose = 'EXAM_FEE'
          DO UPDATE SET payment_attempt_id = EXCLUDED.payment_attempt_id, updated_at = EXCLUDED.updated_at`,
          [
            newUuidV7(nowMs),
            attempt.applicantId,
            attempt.applicationId,
            attempt.examCycleId,
            attempt.amountPaise,
            attempt.id,
            nowIso
          ]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          // Concurrent insert hit partial unique index -> return winning attempt cleanly
          const winner = await this.options.pool.query<PaymentAttemptRow>(
            `${ATTEMPT_SELECT}
             WHERE applicant_id = $1 AND exam_cycle_id = $2 AND purpose = 'EXAM_FEE'
               AND status IN ('CREATED', 'PENDING', 'SUCCESS')
             ORDER BY created_at DESC LIMIT 1`,
            [params.applicantId, params.examCycleId]
          );
          const row = winner.rows[0];
          if (row) {
            const hydrated = this.hydrateAttemptRow(row);
            if (hydrated.status === 'SUCCESS') {
              return { attempt: hydrated, gatewayTimedOut: false };
            }
            const reconciled = await this.reconcileAttempt(hydrated, correlationId);
            return { attempt: reconciled, gatewayTimedOut: false };
          }
        }
        throw err;
      } finally {
        client.release();
      }
    }

    this.attemptsById.set(attempt.id, attempt);
    this.attemptIdByOrder.set(attempt.merchantOrderId, attempt.id);

    // Waived path: ₹0, no gateway call (PAY-02 + PAY-20 waiver memo)
    if (params.waived) {
      await this.transitionToSuccess(
        attempt,
        { gatewayTxnId: `WAIVER_${id.slice(0, 8)}`, cycleKey, waived: true },
        correlationId
      );
      return { attempt, gatewayTimedOut: false };
    }

    return this.placeGatewayOrder(attempt);
  }

  async initiateObjectionFee(
    params: {
      applicantId: string;
      examCycleId: string;
      items: Array<{
        shiftId: z.infer<typeof ObjectionLineSchema>['shiftId'];
        questionNo: number;
        claimedAnswer: z.infer<typeof ObjectionLineSchema>['claimedAnswer'];
      }>;
    },
    correlationId: string
  ): Promise<{
    attempt: PaymentAttemptRecord;
    lines: ObjectionFeeLineRecord[];
    gatewayTimedOut: boolean;
  }> {
    if (params.items.length === 0) {
      throw new HttpProblemError({ status: 400, title: 'At least one objection item is required' });
    }

    // D-01 / PAY-10: Block new objection attempt while previous objection attempt is unresolved
    if (this.options.pool) {
      const existingRes = await this.options.pool.query<PaymentAttemptRow>(
        `${ATTEMPT_SELECT}
         WHERE applicant_id = $1 AND exam_cycle_id = $2 AND purpose = 'OBJECTION_FEE'
           AND status IN ('CREATED', 'PENDING')
         ORDER BY created_at DESC LIMIT 1`,
        [params.applicantId, params.examCycleId]
      );
      if (existingRes.rows[0]) {
        const rec = this.hydrateAttemptRow(existingRes.rows[0]);
        const reconciled = await this.reconcileAttempt(rec, correlationId);
        const lines = await this.listObjectionLinesAsync(reconciled.id);
        return { attempt: reconciled, lines, gatewayTimedOut: false };
      }
    } else {
      for (const existing of this.attemptsById.values()) {
        if (
          existing.applicantId === params.applicantId &&
          existing.examCycleId === params.examCycleId &&
          existing.purpose === 'OBJECTION_FEE' &&
          (existing.status === 'CREATED' || existing.status === 'PENDING')
        ) {
          const reconciled = await this.reconcileAttempt(existing, correlationId);
          return {
            attempt: reconciled,
            lines: this.getObjectionLines(reconciled.id),
            gatewayTimedOut: false
          };
        }
      }
    }

    const nowMs = this.options.clock.nowMs();
    const nowIso = this.options.clock.nowIso();
    const attemptId = newUuidV7(nowMs);
    const merchantOrderId = `OBJ_${attemptId.replace(/-/g, '').slice(0, 18)}`;

    let totalPaise = ZERO_PAISE;
    const lines: ObjectionFeeLineRecord[] = params.items.map((item, idx) => {
      totalPaise = addPaise(totalPaise, OBJECTION_FEE_PAISE);
      const lineId = newUuidV7(nowMs + idx + 1);
      return {
        objectionFeeLineId: lineId,
        paymentAttemptId: attemptId,
        applicantId: params.applicantId,
        examCycleId: params.examCycleId,
        shiftId: item.shiftId,
        questionNo: item.questionNo,
        claimedAnswer: item.claimedAnswer,
        amountPaise: OBJECTION_FEE_PAISE,
        createdAt: nowIso
      };
    });

    const attempt: PaymentAttemptRecord = {
      id: attemptId,
      applicantId: params.applicantId,
      applicationId: null,
      examCycleId: params.examCycleId,
      purpose: 'OBJECTION_FEE',
      merchantOrderId,
      amountPaise: totalPaise,
      status: 'CREATED',
      gatewayOrderId: null,
      gatewayTxnId: null,
      mismatchRecorded: false,
      mismatchDetail: null,
      settledAt: null,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO payment_attempts (
            id, applicant_id, application_id, exam_cycle_id, purpose, merchant_order_id,
            amount_paise, status, version, created_at, updated_at
          ) VALUES ($1,$2,NULL,$3,'OBJECTION_FEE',$4,$5,$6,$7,$8::timestamptz,$9::timestamptz)`,
          [
            attempt.id,
            attempt.applicantId,
            attempt.examCycleId,
            attempt.merchantOrderId,
            attempt.amountPaise,
            attempt.status,
            attempt.version,
            attempt.createdAt,
            attempt.updatedAt
          ]
        );
        await client.query(
          `INSERT INTO payables (
            id, applicant_id, application_id, exam_cycle_id, purpose, amount_paise,
            status, payment_attempt_id, created_at, updated_at
          ) VALUES ($1,$2,NULL,$3,'OBJECTION_FEE',$4,'OPEN',$5,$6::timestamptz,$6::timestamptz)`,
          [
            newUuidV7(nowMs),
            attempt.applicantId,
            attempt.examCycleId,
            attempt.amountPaise,
            attempt.id,
            nowIso
          ]
        );
        for (const line of lines) {
          await client.query(
            `INSERT INTO objection_fee_lines (
              id, payment_attempt_id, applicant_id, exam_cycle_id, shift_id, question_no,
              claimed_answer, amount_paise, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)`,
            [
              line.objectionFeeLineId,
              line.paymentAttemptId,
              line.applicantId,
              line.examCycleId,
              line.shiftId,
              line.questionNo,
              line.claimedAnswer,
              line.amountPaise,
              line.createdAt
            ]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    this.attemptsById.set(attempt.id, attempt);
    this.attemptIdByOrder.set(attempt.merchantOrderId, attempt.id);
    this.linesByAttemptId.set(attempt.id, lines);
    for (const line of lines) {
      this.linesById.set(line.objectionFeeLineId, line);
    }

    const res = await this.placeGatewayOrder(attempt);
    return { ...res, lines };
  }

  private async placeGatewayOrder(
    attempt: PaymentAttemptRecord
  ): Promise<{ attempt: PaymentAttemptRecord; gatewayTimedOut: boolean }> {
    const nowIso = this.options.clock.nowIso();
    attempt.status = 'PENDING';
    attempt.version += 1;
    attempt.updatedAt = nowIso;

    if (this.options.pool) {
      await this.options.pool.query(
        `UPDATE payment_attempts
         SET status = 'PENDING', version = $1, updated_at = $2::timestamptz
         WHERE id = $3 AND status = 'CREATED'`,
        [attempt.version, attempt.updatedAt, attempt.id]
      );
    }

    try {
      const gwOrder = await this.options.gateway.createOrder({
        merchantOrderId: attempt.merchantOrderId,
        amountPaise: attempt.amountPaise
      });
      attempt.gatewayOrderId = gwOrder.gatewayOrderId;
      attempt.gatewayTxnId = gwOrder.gatewayTxnId;
      attempt.updatedAt = this.options.clock.nowIso();

      if (this.options.pool) {
        await this.options.pool.query(
          `UPDATE payment_attempts
           SET gateway_order_id = $1, gateway_txn_id = $2, updated_at = $3::timestamptz
           WHERE id = $4`,
          [attempt.gatewayOrderId, attempt.gatewayTxnId, attempt.updatedAt, attempt.id]
        );
      }
      return { attempt, gatewayTimedOut: false };
    } catch {
      // Gateway timed out: keep PENDING with merchantOrderId so retry / reconciler resolves safely
      return { attempt, gatewayTimedOut: true };
    }
  }

  private async listObjectionLinesAsync(attemptId: string): Promise<ObjectionFeeLineRecord[]> {
    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        payment_attempt_id: string;
        applicant_id: string;
        exam_cycle_id: string;
        shift_id: ObjectionFeeLineRecord['shiftId'];
        question_no: number;
        claimed_answer: ObjectionFeeLineRecord['claimedAnswer'];
        amount_paise: number;
        created_at: string;
      }>(
        `SELECT id, payment_attempt_id, applicant_id, exam_cycle_id, shift_id,
                question_no, claimed_answer, amount_paise, created_at::text
         FROM objection_fee_lines WHERE payment_attempt_id = $1 ORDER BY id ASC`,
        [attemptId]
      );
      const lines = res.rows.map((r) => ({
        objectionFeeLineId: r.id,
        paymentAttemptId: r.payment_attempt_id,
        applicantId: r.applicant_id,
        examCycleId: r.exam_cycle_id,
        shiftId: r.shift_id,
        questionNo: r.question_no,
        claimedAnswer: r.claimed_answer,
        amountPaise: r.amount_paise as Paise,
        createdAt: r.created_at
      }));
      this.linesByAttemptId.set(attemptId, lines);
      for (const l of lines) this.linesById.set(l.objectionFeeLineId, l);
      return lines;
    }
    return this.getObjectionLines(attemptId);
  }

  async handleCallback(
    rawBody: string,
    signatureHex: string,
    payload: CallbackPayload,
    correlationId: string
  ): Promise<{ deduped: boolean; queued: boolean; attempt: PaymentAttemptRecord }> {
    if (!this.options.gateway.verifyCallbackSignature(rawBody, signatureHex)) {
      throw new HttpProblemError({ status: 401, title: 'Invalid Callback Signature' });
    }

    const attempt = await this.getAttemptByOrderAsync(payload.merchantOrderId);

    // Store raw event first & dedupe by (gatewayEventId, payloadHash) (PAY-05)
    const payloadHash = sha256Hex(rawBody);
    const eventKey = `${payload.gatewayEventId}:${payloadHash}`;
    let storedEventId: string | null = null;

    if (this.options.pool) {
      const candidateId = newUuidV7(this.options.clock.nowMs());
      const ins = await this.options.pool.query<{ id: string }>(
        `INSERT INTO gateway_events (id, gateway_event_id, payload_hash, merchant_order_id, raw_payload, processed, received_at)
         VALUES ($1,$2,$3,$4,$5,FALSE,$6::timestamptz)
         ON CONFLICT (gateway_event_id, payload_hash) DO NOTHING
         RETURNING id`,
        [
          candidateId,
          payload.gatewayEventId,
          payloadHash,
          payload.merchantOrderId,
          rawBody,
          this.options.clock.nowIso()
        ]
      );
      if (!ins.rows[0]) {
        return { deduped: true, queued: false, attempt };
      }
      storedEventId = ins.rows[0].id;
    } else {
      if (this.rawEvents.has(eventKey)) {
        return { deduped: true, queued: false, attempt };
      }
      storedEventId = newUuidV7(this.options.clock.nowMs());
      this.rawEvents.set(eventKey, {
        id: storedEventId,
        rawBody,
        payload,
        processed: false
      });
    }

    if (this.enqueueCallback) {
      await this.enqueueCallback({
        eventId: storedEventId,
        rawBody,
        payload,
        correlationId
      });
      return { deduped: false, queued: true, attempt };
    }

    await this.processStoredCallback(storedEventId, payload, correlationId);
    const updated = await this.getAttemptAsync(attempt.id);
    return { deduped: false, queued: false, attempt: updated };
  }

  async processStoredCallback(
    gatewayEventRowId: string,
    payload: CallbackPayload,
    correlationId: string
  ): Promise<void> {
    const attempt = await this.getAttemptByOrderAsync(payload.merchantOrderId);

    // D-02: Status query is authoritative when callback arrives
    try {
      const statusRes = await this.options.gateway.queryStatus(payload.merchantOrderId);
      if (statusRes.status !== 'PENDING' && statusRes.status !== payload.status) {
        await this.recordAlert({
          alertType: 'STATUS_MISMATCH',
          paymentAttemptId: attempt.id,
          merchantOrderId: attempt.merchantOrderId,
          gatewayTxnId: payload.gatewayTxnId,
          detail: `callback=${payload.status} vs query=${statusRes.status}`
        });
        attempt.mismatchRecorded = true;
        attempt.mismatchDetail = `callback=${payload.status} vs query=${statusRes.status}`;
      }
      const authoritative = statusRes.status === 'PENDING' ? payload.status : statusRes.status;
      await this.applyTerminalStatus(
        attempt,
        authoritative,
        statusRes.gatewayTxnId,
        correlationId,
        payload.status === 'SUCCESS' ? payload.gatewayTxnId : undefined
      );
    } catch {
      if (payload.status === 'SUCCESS') {
        await this.applyTerminalStatus(attempt, 'SUCCESS', payload.gatewayTxnId, correlationId);
      }
    }

    if (this.options.pool) {
      await this.options.pool.query(
        'UPDATE gateway_events SET processed = TRUE WHERE id = $1',
        [gatewayEventRowId]
      );
    } else {
      for (const rec of this.rawEvents.values()) {
        if (rec.id === gatewayEventRowId) {
          rec.processed = true;
          break;
        }
      }
    }
  }

  async processPendingGatewayEvents(correlationId = 'gw-event-sweeper'): Promise<number> {
    let processedCount = 0;
    if (this.options.pool) {
      const pending = await this.options.pool.query<{
        id: string;
        raw_payload: CallbackPayload;
      }>(
        `SELECT id, raw_payload FROM gateway_events
         WHERE processed = FALSE
         ORDER BY received_at ASC LIMIT 50`
      );
      for (const row of pending.rows) {
        await this.processStoredCallback(row.id, row.raw_payload, correlationId);
        processedCount += 1;
      }
      return processedCount;
    }

    for (const rec of this.rawEvents.values()) {
      if (!rec.processed) {
        await this.processStoredCallback(rec.id, rec.payload, correlationId);
        processedCount += 1;
      }
    }
    return processedCount;
  }

  async reconcileStaleAttempts(minAgeMs: number, correlationId: string): Promise<number> {
    if (this.options.pool) {
      const res = await this.options.pool.query<PaymentAttemptRow>(
        `${ATTEMPT_SELECT}
         WHERE status IN ('CREATED', 'PENDING')
           AND created_at <= ($1::timestamptz - ($2::double precision * INTERVAL '1 millisecond'))
         ORDER BY created_at ASC LIMIT 50`,
        [this.options.clock.nowIso(), minAgeMs]
      );
      let updated = 0;
      for (const row of res.rows) {
        const rec = this.hydrateAttemptRow(row);
        const prev = rec.status;
        await this.reconcileAttempt(rec, correlationId);
        if (rec.status !== prev) updated += 1;
      }
      return updated;
    }

    const cutoffMs = this.options.clock.nowMs() - minAgeMs;
    let updated = 0;
    for (const attempt of this.attemptsById.values()) {
      if (attempt.status === 'CREATED' || attempt.status === 'PENDING') {
        const createdMs = Date.parse(attempt.createdAt);
        if (createdMs <= cutoffMs) {
          const prev = attempt.status;
          await this.reconcileAttempt(attempt, correlationId);
          if (attempt.status !== prev) updated += 1;
        }
      }
    }
    return updated;
  }

  private async reconcileAttempt(
    attempt: PaymentAttemptRecord,
    correlationId: string
  ): Promise<PaymentAttemptRecord> {
    let statusRes;
    try {
      statusRes = await this.options.gateway.queryStatus(attempt.merchantOrderId);
    } catch {
      return attempt;
    }
    if (statusRes.status === 'SUCCESS' || statusRes.status === 'FAILED') {
      await this.applyTerminalStatus(
        attempt,
        statusRes.status,
        statusRes.gatewayTxnId,
        correlationId
      );
    }
    return attempt;
  }

  private async applyTerminalStatus(
    attempt: PaymentAttemptRecord,
    status: 'SUCCESS' | 'FAILED',
    gatewayTxnId: string,
    correlationId: string,
    callbackTxnId?: string
  ): Promise<void> {
    // PAY-11: Duplicate-capture detection when attempt is already SUCCESS and a second distinct txn captures
    if (attempt.status === 'SUCCESS') {
      const incomingTxn = callbackTxnId ?? gatewayTxnId;
      if (
        status === 'SUCCESS' &&
        attempt.gatewayTxnId &&
        incomingTxn &&
        incomingTxn !== attempt.gatewayTxnId
      ) {
        await this.handleDuplicateCapture(attempt, incomingTxn, correlationId);
      }
      return;
    }

    if (status === 'FAILED') {
      if (attempt.status === 'CREATED' || attempt.status === 'PENDING') {
        attempt.status = 'FAILED';
        attempt.gatewayTxnId = gatewayTxnId;
        attempt.version += 1;
        attempt.updatedAt = this.options.clock.nowIso();

        if (this.options.pool) {
          await this.options.pool.query(
            `UPDATE payment_attempts
             SET status = 'FAILED', gateway_txn_id = $1, mismatch_recorded = $2,
                 mismatch_detail = $3, version = $4, updated_at = $5::timestamptz
             WHERE id = $6 AND status IN ('CREATED', 'PENDING')`,
            [
              attempt.gatewayTxnId,
              attempt.mismatchRecorded,
              attempt.mismatchDetail,
              attempt.version,
              attempt.updatedAt,
              attempt.id
            ]
          );
        }
      }
      return;
    }

    const cycleKey =
      attempt.purpose === 'EXAM_FEE'
        ? `${attempt.applicantId}:${attempt.examCycleId}:EXAM_FEE`
        : `${attempt.id}:OBJECTION_FEE`;
    await this.transitionToSuccess(attempt, { gatewayTxnId, cycleKey }, correlationId);
  }

  private async handleDuplicateCapture(
    attempt: PaymentAttemptRecord,
    extraGatewayTxnId: string,
    correlationId: string
  ): Promise<void> {
    const refundRef = `DUPCAP_${extraGatewayTxnId}`;
    const existingRef = this.refundByRef.get(refundRef);
    if (existingRef) return;

    const nowIso = this.options.clock.nowIso();
    const alertDetail = `Duplicate capture on ${attempt.merchantOrderId}: original=${String(attempt.gatewayTxnId)} extra=${extraGatewayTxnId}`;
    await this.recordAlert({
      alertType: 'DUPLICATE_CAPTURE',
      paymentAttemptId: attempt.id,
      merchantOrderId: attempt.merchantOrderId,
      gatewayTxnId: extraGatewayTxnId,
      detail: alertDetail
    });

    if (attempt.amountPaise <= 0) return;

    const refundRec: RefundRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      paymentAttemptId: attempt.id,
      objectionFeeLineId: null,
      applicantId: attempt.applicantId,
      examCycleId: attempt.examCycleId,
      purpose: attempt.purpose,
      refundReference: refundRef,
      gatewayTxnId: extraGatewayTxnId,
      amountPaise: attempt.amountPaise,
      reason: 'DUPLICATE_CAPTURE',
      status: 'REFUND_PENDING',
      gatewayRefundId: null,
      attempts: 0,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      refundedAt: null
    };

    const postings: LedgerPosting[] = [
      { account: 'gateway:clearing', direction: 'DEBIT', amountPaise: attempt.amountPaise },
      { account: 'liability:duplicate_capture_refund', direction: 'CREDIT', amountPaise: attempt.amountPaise }
    ];
    assertLedgerBalanced(postings);

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const ins = await client.query<{ id: string }>(
          `INSERT INTO refunds (
            id, payment_attempt_id, objection_fee_line_id, applicant_id, exam_cycle_id, purpose,
            refund_reference, amount_paise, status, reason, created_at, updated_at
          ) VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,'REFUND_PENDING',$8,$9::timestamptz,$9::timestamptz)
          ON CONFLICT (refund_reference) DO NOTHING
          RETURNING id`,
          [
            refundRec.id,
            refundRec.paymentAttemptId,
            refundRec.applicantId,
            refundRec.examCycleId,
            refundRec.purpose,
            refundRec.refundReference,
            refundRec.amountPaise,
            refundRec.reason,
            nowIso
          ]
        );
        if (ins.rows[0]) {
          await this.insertLedgerPostingsTx(client, `dupcap:${extraGatewayTxnId}`, postings, nowIso);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    this.recordLedgerPostingsMemory(`dupcap:${extraGatewayTxnId}`, postings, nowIso);
    this.refundsById.set(refundRec.id, refundRec);
    this.refundByRef.set(refundRec.refundReference, refundRec.id);
    await this.processSingleRefund(refundRec, correlationId);
  }

  private async recordAlert(params: {
    alertType: string;
    paymentAttemptId: string | null;
    merchantOrderId: string | null;
    gatewayTxnId: string | null;
    detail: string;
  }): Promise<PaymentAlertRecord> {
    const rec: PaymentAlertRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      alertType: params.alertType,
      paymentAttemptId: params.paymentAttemptId,
      merchantOrderId: params.merchantOrderId,
      gatewayTxnId: params.gatewayTxnId,
      detail: params.detail,
      resolved: false,
      createdAt: this.options.clock.nowIso()
    };
    this.alerts.push(rec);
    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO payment_alerts (
          id, alert_type, payment_attempt_id, merchant_order_id, gateway_txn_id, detail, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)`,
        [
          rec.id,
          rec.alertType,
          rec.paymentAttemptId,
          rec.merchantOrderId,
          rec.gatewayTxnId,
          rec.detail,
          rec.createdAt
        ]
      );
    }
    return rec;
  }

  private async insertLedgerPostingsTx(
    client: PoolClient,
    baseKey: string,
    postings: readonly LedgerPosting[],
    nowIso: string
  ): Promise<void> {
    if (postings.length === 0) return;
    assertLedgerBalanced(postings);
    const txnId = newUuidV7(this.options.clock.nowMs());
    for (const p of postings) {
      await client.query(
        `INSERT INTO ledger_entries (
          id, txn_id, idempotency_key, account, direction, amount_paise, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
        ON CONFLICT (idempotency_key) DO NOTHING`,
        [
          newUuidV7(this.options.clock.nowMs()),
          txnId,
          `${baseKey}:${p.direction}:${p.account}`,
          p.account,
          p.direction,
          p.amountPaise,
          nowIso
        ]
      );
    }
  }

  private recordLedgerPostingsMemory(
    baseKey: string,
    postings: readonly LedgerPosting[],
    nowIso: string
  ): void {
    if (postings.length === 0) return;
    assertLedgerBalanced(postings);
    const txnId = newUuidV7(this.options.clock.nowMs());
    for (const p of postings) {
      const idempKey = `${baseKey}:${p.direction}:${p.account}`;
      if (this.ledger.some((e) => e.idempotencyKey === idempKey)) continue;
      this.ledger.push({
        id: newUuidV7(this.options.clock.nowMs()),
        txnId,
        idempotencyKey: idempKey,
        account: p.account,
        direction: p.direction,
        amountPaise: p.amountPaise,
        createdAt: nowIso
      });
    }
  }

  private async transitionToSuccess(
    attempt: PaymentAttemptRecord,
    meta: { gatewayTxnId: string; cycleKey: string; waived?: boolean },
    correlationId: string
  ): Promise<void> {
    if (
      attempt.status === 'SUCCESS' ||
      this.settledKeys.has(meta.cycleKey) ||
      this.settlingCycleKeys.has(meta.cycleKey)
    ) {
      return;
    }
    this.settlingCycleKeys.add(meta.cycleKey);
    try {
      await this.transitionToSuccessBody(attempt, meta, correlationId);
    } finally {
      this.settlingCycleKeys.delete(meta.cycleKey);
    }
  }

  private async transitionToSuccessBody(
    attempt: PaymentAttemptRecord,
    meta: { gatewayTxnId: string; cycleKey: string; waived?: boolean },
    correlationId: string
  ): Promise<void> {

    const nowMs = this.options.clock.nowMs();
    const nowIso = this.options.clock.nowIso();
    const creditAccount =
      attempt.purpose === 'OBJECTION_FEE' ? 'revenue:objection_fee' : 'revenue:exam_fee';
    const postings: LedgerPosting[] =
      attempt.amountPaise > 0
        ? [
            { account: 'gateway:clearing', direction: 'DEBIT', amountPaise: attempt.amountPaise },
            { account: creditAccount, direction: 'CREDIT', amountPaise: attempt.amountPaise }
          ]
        : [];

    const lines =
      attempt.purpose === 'OBJECTION_FEE' ? await this.listObjectionLinesAsync(attempt.id) : [];

    const nextVersion = attempt.version + 1;
    const isLateObjection =
      attempt.purpose === 'OBJECTION_FEE' &&
      this.objectionCloseAtMs !== null &&
      nowMs > this.objectionCloseAtMs;

    const env =
      attempt.purpose === 'OBJECTION_FEE'
        ? buildEventEnvelope({
            type: 'payment.objection-fee.settled.v1',
            producer: 'parikshahub_payments_svc',
            aggregateId: attempt.id,
            aggregateVersion: nextVersion,
            correlationId,
            clock: this.options.clock,
            payload: {
              paymentAttemptId: attempt.id,
              applicantId: attempt.applicantId,
              examCycleId: attempt.examCycleId,
              totalAmountPaise: attempt.amountPaise,
              lines: lines.map((l) => ({
                objectionFeeLineId: l.objectionFeeLineId,
                shiftId: l.shiftId,
                questionNo: l.questionNo,
                claimedAnswer: l.claimedAnswer
              })),
              settledAt: nowIso
            }
          })
        : buildEventEnvelope({
            type: 'payment.fee.settled.v1',
            producer: 'parikshahub_payments_svc',
            aggregateId: attempt.id,
            aggregateVersion: nextVersion,
            correlationId,
            clock: this.options.clock,
            payload: {
              paymentAttemptId: attempt.id,
              applicationId: attempt.applicationId ?? attempt.id,
              applicantId: attempt.applicantId,
              examCycleId: attempt.examCycleId,
              amountPaise: attempt.amountPaise,
              merchantOrderId: attempt.merchantOrderId,
              gatewayTxnId: meta.gatewayTxnId,
              settledAt: nowIso
            }
          });

    const lateRefunds: RefundRecord[] = [];
    if (isLateObjection) {
      for (const l of lines) {
        lateRefunds.push({
          id: newUuidV7(nowMs),
          paymentAttemptId: attempt.id,
          objectionFeeLineId: l.objectionFeeLineId,
          applicantId: attempt.applicantId,
          examCycleId: attempt.examCycleId,
          purpose: 'OBJECTION_FEE',
          refundReference: `LATE_OBJ_${l.objectionFeeLineId}`,
          gatewayTxnId: meta.gatewayTxnId,
          amountPaise: l.amountPaise,
          reason: 'LATE_OBJECTION_AFTER_WINDOW',
          status: 'REFUND_PENDING',
          gatewayRefundId: null,
          attempts: 0,
          lastError: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          refundedAt: null
        });
      }
    }

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const locked = await client.query<PaymentAttemptRow>(
          `${ATTEMPT_SELECT} WHERE id = $1 FOR UPDATE`,
          [attempt.id]
        );
        const lockedRow = locked.rows[0];
        if (!lockedRow || lockedRow.status === 'SUCCESS') {
          await client.query('COMMIT');
          if (lockedRow) this.hydrateAttemptRow(lockedRow);
          return;
        }

        await client.query(
          `UPDATE payment_attempts
           SET status = 'SUCCESS', gateway_txn_id = $1, settled_at = $2::timestamptz,
               mismatch_recorded = $3, mismatch_detail = $4, version = $5, updated_at = $6::timestamptz
           WHERE id = $7`,
          [
            meta.gatewayTxnId,
            nowIso,
            attempt.mismatchRecorded,
            attempt.mismatchDetail,
            nextVersion,
            nowIso,
            attempt.id
          ]
        );
        await client.query(
          `UPDATE payables
           SET status = $1, updated_at = $2::timestamptz
           WHERE payment_attempt_id = $3`,
          [meta.waived ? 'WAIVED' : 'SETTLED', nowIso, attempt.id]
        );
        if (meta.waived) {
          await client.query(
            `INSERT INTO waiver_memos (id, payment_attempt_id, applicant_id, exam_cycle_id, waived_value_paise, created_at)
             VALUES ($1,$2,$3,$4,$5,$6::timestamptz)`,
            [
              newUuidV7(nowMs),
              attempt.id,
              attempt.applicantId,
              attempt.examCycleId,
              EXAM_FEE_PAISE,
              nowIso
            ]
          );
        }
        await this.insertLedgerPostingsTx(client, `settle:${attempt.id}`, postings, nowIso);
        await enqueueOutboxEvent(client, env);

        for (const lr of lateRefunds) {
          await client.query(
            `INSERT INTO refunds (
              id, payment_attempt_id, objection_fee_line_id, applicant_id, exam_cycle_id, purpose,
              refund_reference, amount_paise, status, reason, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'REFUND_PENDING',$9,$10::timestamptz,$10::timestamptz)
            ON CONFLICT (objection_fee_line_id) DO NOTHING`,
            [
              lr.id,
              lr.paymentAttemptId,
              lr.objectionFeeLineId,
              lr.applicantId,
              lr.examCycleId,
              lr.purpose,
              lr.refundReference,
              lr.amountPaise,
              lr.reason,
              nowIso
            ]
          );
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          return;
        }
        throw err;
      } finally {
        client.release();
      }
    }

    this.settledKeys.add(meta.cycleKey);
    attempt.status = 'SUCCESS';
    attempt.gatewayTxnId = meta.gatewayTxnId;
    attempt.settledAt = nowIso;
    attempt.version = nextVersion;
    attempt.updatedAt = nowIso;

    this.recordLedgerPostingsMemory(`settle:${attempt.id}`, postings, nowIso);
    this.emittedEvents.push(env);

    for (const lr of lateRefunds) {
      if (!this.refundByLineId.has(lr.objectionFeeLineId ?? '')) {
        this.refundsById.set(lr.id, lr);
        if (lr.objectionFeeLineId) this.refundByLineId.set(lr.objectionFeeLineId, lr.id);
        this.refundByRef.set(lr.refundReference, lr.id);
      }
    }
  }

  async createObjectionRefundForLine(params: {
    objectionFeeLineId: string;
    reason?: string;
  }): Promise<{ created: boolean; refund: RefundRecord | null }> {
    if (this.options.pool) {
      const lineRes = await this.options.pool.query<{
        id: string;
        payment_attempt_id: string;
        applicant_id: string;
        exam_cycle_id: string;
        amount_paise: number;
        gateway_txn_id: string | null;
      }>(
        `SELECT l.id, l.payment_attempt_id, l.applicant_id, l.exam_cycle_id, l.amount_paise, a.gateway_txn_id
         FROM objection_fee_lines l
         JOIN payment_attempts a ON a.id = l.payment_attempt_id
         WHERE l.id = $1 LIMIT 1`,
        [params.objectionFeeLineId]
      );
      const lineRow = lineRes.rows[0];
      if (!lineRow || !lineRow.gateway_txn_id) {
        return { created: false, refund: null };
      }
      const nowIso = this.options.clock.nowIso();
      const rec: RefundRecord = {
        id: newUuidV7(this.options.clock.nowMs()),
        paymentAttemptId: lineRow.payment_attempt_id,
        objectionFeeLineId: lineRow.id,
        applicantId: lineRow.applicant_id,
        examCycleId: lineRow.exam_cycle_id,
        purpose: 'OBJECTION_FEE',
        refundReference: `REF_LINE_${lineRow.id}`,
        gatewayTxnId: lineRow.gateway_txn_id,
        amountPaise: lineRow.amount_paise as Paise,
        reason: params.reason ?? 'OBJECTION_UPHELD',
        status: 'REFUND_PENDING',
        gatewayRefundId: null,
        attempts: 0,
        lastError: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        refundedAt: null
      };
      const ins = await this.options.pool.query<{ id: string }>(
        `INSERT INTO refunds (
          id, payment_attempt_id, objection_fee_line_id, applicant_id, exam_cycle_id, purpose,
          refund_reference, amount_paise, status, reason, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,'OBJECTION_FEE',$6,$7,'REFUND_PENDING',$8,$9::timestamptz,$9::timestamptz)
        ON CONFLICT (objection_fee_line_id) DO NOTHING
        RETURNING id`,
        [
          rec.id,
          rec.paymentAttemptId,
          rec.objectionFeeLineId,
          rec.applicantId,
          rec.examCycleId,
          rec.refundReference,
          rec.amountPaise,
          rec.reason,
          nowIso
        ]
      );
      if (!ins.rows[0]) {
        return { created: false, refund: null };
      }
      this.refundsById.set(rec.id, rec);
      this.refundByLineId.set(lineRow.id, rec.id);
      this.refundByRef.set(rec.refundReference, rec.id);
      return { created: true, refund: rec };
    }

    const existingId = this.refundByLineId.get(params.objectionFeeLineId);
    if (existingId) {
      return { created: false, refund: this.refundsById.get(existingId) ?? null };
    }
    const line = this.linesById.get(params.objectionFeeLineId);
    if (!line) return { created: false, refund: null };
    const parentAttempt = this.attemptsById.get(line.paymentAttemptId);
    const nowIso = this.options.clock.nowIso();
    const rec: RefundRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      paymentAttemptId: line.paymentAttemptId,
      objectionFeeLineId: line.objectionFeeLineId,
      applicantId: line.applicantId,
      examCycleId: line.examCycleId,
      purpose: 'OBJECTION_FEE',
      refundReference: `REF_LINE_${line.objectionFeeLineId}`,
      gatewayTxnId: parentAttempt?.gatewayTxnId ?? 'UNKNOWN_TXN',
      amountPaise: line.amountPaise,
      reason: params.reason ?? 'OBJECTION_UPHELD',
      status: 'REFUND_PENDING',
      gatewayRefundId: null,
      attempts: 0,
      lastError: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      refundedAt: null
    };
    this.refundsById.set(rec.id, rec);
    this.refundByLineId.set(line.objectionFeeLineId, rec.id);
    this.refundByRef.set(rec.refundReference, rec.id);
    return { created: true, refund: rec };
  }

  async processPendingRefunds(correlationId = 'refund-worker'): Promise<number> {
    let processed = 0;
    if (this.options.pool) {
      const pending = await this.options.pool.query<{
        id: string;
        payment_attempt_id: string;
        objection_fee_line_id: string | null;
        applicant_id: string | null;
        exam_cycle_id: string | null;
        purpose: PaymentPurpose | null;
        refund_reference: string;
        amount_paise: number;
        status: RefundStatus;
        gateway_refund_id: string | null;
        attempts: number;
        last_error: string | null;
        reason: string | null;
        created_at: string;
        updated_at: string;
        refunded_at: string | null;
        parent_gateway_txn_id: string | null;
        parent_applicant_id: string;
        parent_exam_cycle_id: string;
        parent_purpose: PaymentPurpose;
      }>(
        `SELECT r.id, r.payment_attempt_id, r.objection_fee_line_id, r.applicant_id,
                r.exam_cycle_id, r.purpose, r.refund_reference, r.amount_paise,
                r.status, r.gateway_refund_id, r.attempts, r.last_error, r.reason,
                r.created_at::text, r.updated_at::text, r.refunded_at::text,
                a.gateway_txn_id AS parent_gateway_txn_id,
                a.applicant_id AS parent_applicant_id,
                a.exam_cycle_id AS parent_exam_cycle_id,
                a.purpose AS parent_purpose
         FROM refunds r
         JOIN payment_attempts a ON a.id = r.payment_attempt_id
         WHERE r.status = 'REFUND_PENDING'
         ORDER BY r.created_at ASC LIMIT 50`
      );
      for (const row of pending.rows) {
        const rec: RefundRecord = {
          id: row.id,
          paymentAttemptId: row.payment_attempt_id,
          objectionFeeLineId: row.objection_fee_line_id,
          applicantId: row.applicant_id ?? row.parent_applicant_id,
          examCycleId: row.exam_cycle_id ?? row.parent_exam_cycle_id,
          purpose: row.purpose ?? row.parent_purpose,
          refundReference: row.refund_reference,
          gatewayTxnId: row.parent_gateway_txn_id ?? row.refund_reference,
          amountPaise: row.amount_paise as Paise,
          reason: row.reason ?? 'REFUND',
          status: row.status,
          gatewayRefundId: row.gateway_refund_id,
          attempts: row.attempts,
          lastError: row.last_error,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          refundedAt: row.refunded_at
        };
        const ok = await this.processSingleRefund(rec, correlationId);
        if (ok) processed += 1;
      }
      return processed;
    }

    for (const rec of this.refundsById.values()) {
      if (rec.status === 'REFUND_PENDING') {
        const ok = await this.processSingleRefund(rec, correlationId);
        if (ok) processed += 1;
      }
    }
    return processed;
  }

  private async processSingleRefund(rec: RefundRecord, correlationId: string): Promise<boolean> {
    if (rec.status === 'REFUNDED') return false;

    let gatewayRefundId: string | null = null;
    try {
      const res = await this.options.gateway.refund({
        refundReference: rec.refundReference,
        gatewayTxnId: rec.gatewayTxnId,
        amountPaise: rec.amountPaise
      });
      gatewayRefundId = res.gatewayRefundId;
    } catch (err) {
      // PAY-15: On timeout/network failure, query by idempotent refundReference before giving up
      if (this.options.gateway.queryRefund) {
        try {
          const queried = await this.options.gateway.queryRefund(rec.refundReference);
          gatewayRefundId = queried.gatewayRefundId;
        } catch {
          // Leave REFUND_PENDING for next retry tick
        }
      }
      if (!gatewayRefundId) {
        rec.attempts += 1;
        rec.lastError = err instanceof Error ? err.message : String(err);
        rec.updatedAt = this.options.clock.nowIso();
        if (this.options.pool) {
          await this.options.pool.query(
            `UPDATE refunds SET attempts = $1, last_error = $2, updated_at = $3::timestamptz WHERE id = $4`,
            [rec.attempts, rec.lastError.slice(0, 400), rec.updatedAt, rec.id]
          );
        }
        return false;
      }
    }

    const nowIso = this.options.clock.nowIso();
    const env = rec.objectionFeeLineId
      ? buildEventEnvelope({
          type: 'payment.objection-fee.refunded.v1',
          producer: 'parikshahub_payments_svc',
          aggregateId: rec.id,
          aggregateVersion: 2,
          correlationId,
          clock: this.options.clock,
          payload: {
            refundId: rec.id,
            objectionFeeLineId: rec.objectionFeeLineId,
            applicantId: rec.applicantId,
            examCycleId: rec.examCycleId,
            amountPaise: rec.amountPaise,
            refundedAt: nowIso
          }
        })
      : buildEventEnvelope({
          type: 'payment.fee.refunded.v1',
          producer: 'parikshahub_payments_svc',
          aggregateId: rec.id,
          aggregateVersion: 2,
          correlationId,
          clock: this.options.clock,
          payload: {
            refundId: rec.id,
            paymentAttemptId: rec.paymentAttemptId,
            applicantId: rec.applicantId,
            examCycleId: rec.examCycleId,
            amountPaise: rec.amountPaise,
            reason: rec.reason,
            refundedAt: nowIso
          }
        });

    const postings: LedgerPosting[] = [
      { account: 'expense:refunds', direction: 'DEBIT', amountPaise: rec.amountPaise },
      { account: 'gateway:clearing', direction: 'CREDIT', amountPaise: rec.amountPaise }
    ];

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const upd = await client.query<{ id: string }>(
          `UPDATE refunds
           SET status = 'REFUNDED', gateway_refund_id = $1, refunded_at = $2::timestamptz,
               updated_at = $2::timestamptz, last_error = NULL
           WHERE id = $3 AND status = 'REFUND_PENDING'
           RETURNING id`,
          [gatewayRefundId, nowIso, rec.id]
        );
        if (!upd.rows[0]) {
          await client.query('COMMIT');
          return false;
        }
        await this.insertLedgerPostingsTx(client, `refund:${rec.refundReference}`, postings, nowIso);
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    rec.status = 'REFUNDED';
    rec.gatewayRefundId = gatewayRefundId;
    rec.refundedAt = nowIso;
    rec.updatedAt = nowIso;
    this.recordLedgerPostingsMemory(`refund:${rec.refundReference}`, postings, nowIso);
    this.emittedEvents.push(env);
    return true;
  }

  async handleBrokerEvent(raw: unknown): Promise<{ processed: boolean; duplicate: boolean }> {
    const env = raw as EventEnvelope | null | undefined;
    if (!env?.id || !env.type) {
      throw new Error('Malformed broker message');
    }

    if (env.type === 'payments.callback.received') {
      const payload = env.payload as Partial<{
        gatewayEventRowId: string;
        callback: CallbackPayload;
      }>;
      if (typeof payload.gatewayEventRowId === 'string' && payload.callback) {
        await this.processStoredCallback(
          payload.gatewayEventRowId,
          payload.callback,
          env.correlationId
        );
      }
      return { processed: true, duplicate: false };
    }

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      const postCommit = { runRefunds: false };
      try {
        await client.query('BEGIN');
        const inboxRes = await consumeIdempotently(
          client,
          {
            eventId: env.id,
            consumer: 'parikshahub_payments_svc',
            clock: this.options.clock
          },
          async () => {
            if (env.type === 'answerkey.objection.decided.v1') {
              const outcome = env.payload.outcome;
              const lineId = env.payload.objectionFeeLineId;
              if (outcome === 'UPHELD' && typeof lineId === 'string') {
                await this.createObjectionRefundForLine({
                  objectionFeeLineId: lineId,
                  reason: 'OBJECTION_UPHELD'
                });
                postCommit.runRefunds = true;
              }
            } else if (env.type === 'control.exam-config.published.v1') {
              const windowRaw = env.payload.window as z.infer<typeof ExamConfigWindowDto> | undefined;
              if (windowRaw?.objectionCloseAt) {
                this.applyExamConfigWindow(windowRaw);
              }
            }
          }
        );
        await client.query('COMMIT');
        if (postCommit.runRefunds) {
          await this.processPendingRefunds(env.correlationId);
        }
        return { processed: inboxRes.processed, duplicate: inboxRes.duplicate };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    if (this.seenBrokerEvents.has(env.id)) {
      return { processed: false, duplicate: true };
    }
    this.seenBrokerEvents.add(env.id);

    if (env.type === 'answerkey.objection.decided.v1') {
      const outcome = env.payload.outcome;
      const lineId = env.payload.objectionFeeLineId;
      if (outcome === 'UPHELD' && typeof lineId === 'string') {
        await this.createObjectionRefundForLine({
          objectionFeeLineId: lineId,
          reason: 'OBJECTION_UPHELD'
        });
        await this.processPendingRefunds(env.correlationId);
      }
    } else if (env.type === 'control.exam-config.published.v1') {
      const windowRaw = env.payload.window as z.infer<typeof ExamConfigWindowDto> | undefined;
      if (windowRaw?.objectionCloseAt) {
        this.applyExamConfigWindow(windowRaw);
      }
    }
    return { processed: true, duplicate: false };
  }

  // PAY-18: Finance console APIs & audited force re-query
  async listAttempts(filters?: { applicantId?: string; status?: PaymentStatus }): Promise<PaymentAttemptRecord[]> {
    if (this.options.pool) {
      const res = await this.options.pool.query<PaymentAttemptRow>(
        `${ATTEMPT_SELECT}
         WHERE ($1::uuid IS NULL OR applicant_id = $1::uuid)
           AND ($2::text IS NULL OR status = $2::text)
         ORDER BY created_at DESC LIMIT 200`,
        [filters?.applicantId ?? null, filters?.status ?? null]
      );
      return res.rows.map((r) => this.hydrateAttemptRow(r));
    }
    return Array.from(this.attemptsById.values()).filter(
      (a) =>
        (!filters?.applicantId || a.applicantId === filters.applicantId) &&
        (!filters?.status || a.status === filters.status)
    );
  }

  async forceRequeryAttempt(
    attemptId: string,
    staffId: string,
    correlationId: string
  ): Promise<PaymentAttemptRecord> {
    const attempt = await this.getAttemptAsync(attemptId);
    const updated = await this.reconcileAttempt(attempt, correlationId);
    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO finance_audit_log (id, staff_id, action, payment_attempt_id, detail, created_at)
         VALUES ($1,$2,'FORCE_REQUERY',$3,$4,$5::timestamptz)`,
        [
          newUuidV7(this.options.clock.nowMs()),
          staffId,
          attempt.id,
          `Requeried ${attempt.merchantOrderId} -> status=${updated.status}`,
          this.options.clock.nowIso()
        ]
      );
    }
    return updated;
  }

  async listAlertsAsync(): Promise<PaymentAlertRecord[]> {
    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        alert_type: string;
        payment_attempt_id: string | null;
        merchant_order_id: string | null;
        gateway_txn_id: string | null;
        detail: string;
        resolved: boolean;
        created_at: string;
      }>(
        `SELECT id, alert_type, payment_attempt_id, merchant_order_id, gateway_txn_id,
                detail, resolved, created_at::text
         FROM payment_alerts ORDER BY created_at DESC LIMIT 200`
      );
      return res.rows.map((r) => ({
        id: r.id,
        alertType: r.alert_type,
        paymentAttemptId: r.payment_attempt_id,
        merchantOrderId: r.merchant_order_id,
        gatewayTxnId: r.gateway_txn_id,
        detail: r.detail,
        resolved: r.resolved,
        createdAt: r.created_at
      }));
    }
    return [...this.alerts];
  }

  async getDailyCollectionSummary(datePrefix?: string): Promise<{
    datePrefix: string;
    totalAttempts: number;
    settledCount: number;
    waivedCount: number;
    grossCollectedPaise: number;
    refundedPaise: number;
    netCollectedPaise: number;
    rows: PaymentAttemptRecord[];
  }> {
    const dayPrefix = datePrefix ?? this.options.clock.nowIso().slice(0, 10);
    const allAttempts = await this.listAttempts();
    const rows = allAttempts.filter((a) => a.createdAt.startsWith(dayPrefix));
    const settled = rows.filter((a) => a.status === 'SUCCESS');
    const waivedCount = settled.filter((a) => a.amountPaise === 0).length;
    const grossCollectedPaise = settled.reduce((sum, a) => sum + a.amountPaise, 0);

    let refundedPaise = 0;
    if (this.options.pool) {
      const refRes = await this.options.pool.query<{ total: string }>(
        `SELECT COALESCE(SUM(amount_paise), 0)::text AS total
         FROM refunds WHERE status = 'REFUNDED' AND refunded_at::text LIKE $1`,
        [`${dayPrefix}%`]
      );
      refundedPaise = Number.parseInt(refRes.rows[0]?.total ?? '0', 10);
    } else {
      for (const r of this.refundsById.values()) {
        if (r.status === 'REFUNDED' && r.refundedAt?.startsWith(dayPrefix)) {
          refundedPaise += r.amountPaise;
        }
      }
    }

    return {
      datePrefix: dayPrefix,
      totalAttempts: rows.length,
      settledCount: settled.length,
      waivedCount,
      grossCollectedPaise,
      refundedPaise,
      netCollectedPaise: grossCollectedPaise - refundedPaise,
      rows
    };
  }

  // PAY-19: Daily settlement-file reconciliation against gateway simulator report
  async reconcileWithSettlementReport(datePrefix?: string): Promise<{
    generatedAt: string;
    gatewaySettledCount: number;
    matchedCount: number;
    mismatches: string[];
  }> {
    if (!this.options.gateway.fetchSettlementReport) {
      throw new HttpProblemError({
        status: 501,
        title: 'Settlement report adapter not supported'
      });
    }
    const report: GatewaySettlementReport =
      await this.options.gateway.fetchSettlementReport(datePrefix);
    const attempts = await this.listAttempts();
    const byOrder = new Map(attempts.map((a) => [a.merchantOrderId, a]));

    let matchedCount = 0;
    const mismatches: string[] = [];
    for (const s of report.settlements) {
      const local = byOrder.get(s.merchantOrderId);
      if (!local) {
        const msg = `Missing local attempt for gateway order ${s.merchantOrderId}`;
        mismatches.push(msg);
        await this.recordAlert({
          alertType: 'SETTLEMENT_MISSING_LOCAL',
          paymentAttemptId: null,
          merchantOrderId: s.merchantOrderId,
          gatewayTxnId: s.gatewayTxnId,
          detail: msg
        });
      } else if (local.status !== 'SUCCESS' || local.amountPaise !== s.amountPaise) {
        const msg = `Order ${s.merchantOrderId} mismatch: local(${local.status},${String(local.amountPaise)}) vs gw(SUCCESS,${String(s.amountPaise)})`;
        mismatches.push(msg);
        await this.recordAlert({
          alertType: 'SETTLEMENT_MISMATCH',
          paymentAttemptId: local.id,
          merchantOrderId: s.merchantOrderId,
          gatewayTxnId: s.gatewayTxnId,
          detail: msg
        });
      } else {
        matchedCount += 1;
      }
    }

    return {
      generatedAt: report.generatedAt,
      gatewaySettledCount: report.settlements.length,
      matchedCount,
      mismatches
    };
  }

  checkInvariants() {
    const feeCount = new Map<string, number>();
    for (const a of this.attemptsById.values()) {
      if (a.purpose === 'EXAM_FEE' && a.status === 'SUCCESS') {
        const k = `${a.applicantId}:${a.examCycleId}`;
        feeCount.set(k, (feeCount.get(k) ?? 0) + 1);
      }
    }
    const doubleCharged = Array.from(feeCount.values()).some((c) => c > 1);

    const lineRefundCount = new Map<string, number>();
    for (const r of this.refundsById.values()) {
      if (r.objectionFeeLineId) {
        lineRefundCount.set(
          r.objectionFeeLineId,
          (lineRefundCount.get(r.objectionFeeLineId) ?? 0) + 1
        );
      }
    }
    const doubleRefundedLine = Array.from(lineRefundCount.values()).some((c) => c > 1);

    let debits = 0;
    let credits = 0;
    for (const e of this.ledger) {
      if (e.direction === 'DEBIT') debits += e.amountPaise;
      else credits += e.amountPaise;
    }
    const ledgerBalanced = debits === credits;

    return {
      ok: !doubleCharged && !doubleRefundedLine && ledgerBalanced,
      checks: [
        { name: 'fee_charged_at_most_once', ok: !doubleCharged },
        { name: 'refund_at_most_once_per_line', ok: !doubleRefundedLine },
        { name: 'ledger_balanced', ok: ledgerBalanced }
      ]
    };
  }

  async checkInvariantsAsync(): Promise<{
    ok: boolean;
    checks: Array<{ name: string; ok: boolean }>;
  }> {
    if (!this.options.pool) {
      return this.checkInvariants();
    }
    const feeDup = await this.options.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM (
         SELECT applicant_id, exam_cycle_id FROM payment_attempts
         WHERE purpose = 'EXAM_FEE' AND status = 'SUCCESS'
         GROUP BY applicant_id, exam_cycle_id HAVING COUNT(*) > 1
       ) t`
    );
    const feeOk = Number(feeDup.rows[0]?.count ?? '0') === 0;

    const lineDup = await this.options.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM (
         SELECT objection_fee_line_id FROM refunds
         WHERE objection_fee_line_id IS NOT NULL
         GROUP BY objection_fee_line_id HAVING COUNT(*) > 1
       ) t`
    );
    const refundOk = Number(lineDup.rows[0]?.count ?? '0') === 0;

    const balRes = await this.options.pool.query<{ delta: string }>(
      `SELECT COALESCE(SUM(CASE WHEN direction='DEBIT' THEN amount_paise ELSE -amount_paise END), 0)::text AS delta
       FROM ledger_entries`
    );
    const ledgerBalanced = Number(balRes.rows[0]?.delta ?? '0') === 0;

    return {
      ok: feeOk && refundOk && ledgerBalanced,
      checks: [
        { name: 'fee_charged_at_most_once', ok: feeOk },
        { name: 'refund_at_most_once_per_line', ok: refundOk },
        { name: 'ledger_balanced', ok: ledgerBalanced }
      ]
    };
  }
}
