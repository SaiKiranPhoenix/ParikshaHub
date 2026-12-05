import type { Pool } from 'pg';
import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import {
  EXAM_FEE_PAISE,
  ZERO_PAISE,
  assertLedgerBalanced,
  type LedgerPosting,
  type Paise
} from '@parikshahub/money';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import type { PaymentGatewayAdapter } from './gateway.js';

export type PaymentStatus = 'CREATED' | 'PENDING' | 'SUCCESS' | 'FAILED' | 'EXPIRED';
export type PaymentPurpose = 'EXAM_FEE' | 'OBJECTION_FEE';

export interface PaymentAttemptRecord {
  id: string;
  applicantId: string;
  applicationId: string;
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

export interface LedgerEntryRecord {
  id: string;
  txnId: string;
  idempotencyKey: string;
  account: string;
  direction: 'DEBIT' | 'CREDIT';
  amountPaise: Paise;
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

export class PaymentsService {
  private readonly attemptsById = new Map<string, PaymentAttemptRecord>();
  private readonly attemptIdByOrder = new Map<string, string>();
  private readonly rawEventsSeen = new Set<string>();
  private readonly settledKeys = new Set<string>();
  private readonly ledger: LedgerEntryRecord[] = [];
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      gateway: PaymentGatewayAdapter;
      pool?: Pool;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getLedger(): readonly LedgerEntryRecord[] {
    return this.ledger;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getAttempt(attemptId: string): PaymentAttemptRecord {
    const rec = this.attemptsById.get(attemptId);
    if (!rec) throw new HttpProblemError({ status: 404, title: 'Payment Attempt Not Found' });
    return rec;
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

    // Return already-settled or active non-terminal attempt (PAY-03 / PAY-10 / D-01)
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
          // Reconcile active attempt via status query before returning
          const reconciled = await this.reconcileAttempt(existing, correlationId);
          return { attempt: reconciled, gatewayTimedOut: false };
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

    this.attemptsById.set(attempt.id, attempt);
    this.attemptIdByOrder.set(attempt.merchantOrderId, attempt.id);

    if (this.options.pool) {
      await this.options.pool.query(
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
    }

    // Waived path: ₹0, no gateway call (PAY-02)
    if (params.waived) {
      await this.transitionToSuccess(
        attempt,
        { gatewayTxnId: `WAIVER_${id.slice(0, 8)}`, cycleKey },
        correlationId
      );
      return { attempt, gatewayTimedOut: false };
    }

    attempt.status = 'PENDING';
    attempt.version += 1;
    attempt.updatedAt = this.options.clock.nowIso();

    try {
      const gwOrder = await this.options.gateway.createOrder({
        merchantOrderId: attempt.merchantOrderId,
        amountPaise: attempt.amountPaise
      });
      attempt.gatewayOrderId = gwOrder.gatewayOrderId;
      attempt.gatewayTxnId = gwOrder.gatewayTxnId;
      return { attempt, gatewayTimedOut: false };
    } catch {
      // Gateway timed out: keep PENDING with merchantOrderId so retry / reconciler resolves safely
      return { attempt, gatewayTimedOut: true };
    }
  }

  async handleCallback(
    rawBody: string,
    signatureHex: string,
    payload: CallbackPayload,
    correlationId: string
  ): Promise<{ deduped: boolean; attempt: PaymentAttemptRecord }> {
    if (!this.options.gateway.verifyCallbackSignature(rawBody, signatureHex)) {
      throw new HttpProblemError({ status: 401, title: 'Invalid Callback Signature' });
    }

    // Store raw event first & dedupe by (gatewayEventId, payloadHash)
    const payloadHash = sha256Hex(rawBody);
    const eventKey = `${payload.gatewayEventId}:${payloadHash}`;

    const attemptId = this.attemptIdByOrder.get(payload.merchantOrderId);
    if (!attemptId) {
      throw new HttpProblemError({ status: 404, title: 'Order Not Found' });
    }
    const attempt = this.getAttempt(attemptId);

    if (this.rawEventsSeen.has(eventKey)) {
      return { deduped: true, attempt };
    }
    this.rawEventsSeen.add(eventKey);

    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO gateway_events (id, gateway_event_id, payload_hash, merchant_order_id, raw_payload, received_at)
         VALUES ($1,$2,$3,$4,$5,$6::timestamptz)
         ON CONFLICT (gateway_event_id, payload_hash) DO NOTHING`,
        [
          newUuidV7(this.options.clock.nowMs()),
          payload.gatewayEventId,
          payloadHash,
          payload.merchantOrderId,
          rawBody,
          this.options.clock.nowIso()
        ]
      );
    }

    // D-02: Status query is authoritative when callback arrives
    try {
      const statusRes = await this.options.gateway.queryStatus(payload.merchantOrderId);
      if (statusRes.status !== 'PENDING' && statusRes.status !== payload.status) {
        attempt.mismatchRecorded = true;
        attempt.mismatchDetail = `callback=${payload.status} vs query=${statusRes.status}`;
      }
      const authoritative = statusRes.status === 'PENDING' ? payload.status : statusRes.status;
      await this.applyTerminalStatus(attempt, authoritative, statusRes.gatewayTxnId, correlationId);
    } catch {
      // If status query unavailable, apply monotonically only for SUCCESS
      if (payload.status === 'SUCCESS') {
        await this.applyTerminalStatus(attempt, 'SUCCESS', payload.gatewayTxnId, correlationId);
      }
    }

    return { deduped: false, attempt };
  }

  async reconcileStaleAttempts(minAgeMs: number, correlationId: string): Promise<number> {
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
    correlationId: string
  ): Promise<void> {
    // Monotonicity: SUCCESS is terminal; never regress
    if (attempt.status === 'SUCCESS') return;

    if (status === 'FAILED') {
      if (attempt.status === 'CREATED' || attempt.status === 'PENDING') {
        attempt.status = 'FAILED';
        attempt.gatewayTxnId = gatewayTxnId;
        attempt.version += 1;
        attempt.updatedAt = this.options.clock.nowIso();
      }
      return;
    }

    const cycleKey = `${attempt.applicantId}:${attempt.examCycleId}:${attempt.purpose}`;
    await this.transitionToSuccess(attempt, { gatewayTxnId, cycleKey }, correlationId);
  }

  private async transitionToSuccess(
    attempt: PaymentAttemptRecord,
    meta: { gatewayTxnId: string; cycleKey: string },
    correlationId: string
  ): Promise<void> {
    if (attempt.status === 'SUCCESS' || this.settledKeys.has(meta.cycleKey)) {
      return;
    }
    this.settledKeys.add(meta.cycleKey);

    const nowIso = this.options.clock.nowIso();
    attempt.status = 'SUCCESS';
    attempt.gatewayTxnId = meta.gatewayTxnId;
    attempt.settledAt = nowIso;
    attempt.version += 1;
    attempt.updatedAt = nowIso;

    const postings: LedgerPosting[] =
      attempt.amountPaise > 0
        ? [
            { account: 'gateway:clearing', direction: 'DEBIT', amountPaise: attempt.amountPaise },
            { account: 'revenue:exam_fee', direction: 'CREDIT', amountPaise: attempt.amountPaise }
          ]
        : [];

    if (postings.length > 0) {
      assertLedgerBalanced(postings);
      const txnId = newUuidV7(this.options.clock.nowMs());
      for (const p of postings) {
        this.ledger.push({
          id: newUuidV7(this.options.clock.nowMs()),
          txnId,
          idempotencyKey: `settle:${attempt.id}:${p.direction}`,
          account: p.account,
          direction: p.direction,
          amountPaise: p.amountPaise,
          createdAt: nowIso
        });
      }
    }

    const env = buildEventEnvelope({
      type: 'payment.fee.settled.v1',
      producer: 'parikshahub_payments_svc',
      aggregateId: attempt.id,
      aggregateVersion: attempt.version,
      correlationId,
      clock: this.options.clock,
      payload: {
        paymentAttemptId: attempt.id,
        applicationId: attempt.applicationId,
        applicantId: attempt.applicantId,
        examCycleId: attempt.examCycleId,
        amountPaise: attempt.amountPaise,
        merchantOrderId: attempt.merchantOrderId,
        gatewayTxnId: meta.gatewayTxnId,
        settledAt: nowIso
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `UPDATE payment_attempts
           SET status = 'SUCCESS', gateway_txn_id = $1, settled_at = $2::timestamptz,
               mismatch_recorded = $3, mismatch_detail = $4, version = $5, updated_at = $6::timestamptz
           WHERE id = $7`,
          [
            attempt.gatewayTxnId,
            attempt.settledAt,
            attempt.mismatchRecorded,
            attempt.mismatchDetail,
            attempt.version,
            attempt.updatedAt,
            attempt.id
          ]
        );
        await enqueueOutboxEvent(client, env);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    this.emittedEvents.push(env);
  }

  checkInvariants() {
    // INV-01: fee settled <= 1 per (applicant, examCycle) and ledger debits == credits
    const feeCount = new Map<string, number>();
    for (const a of this.attemptsById.values()) {
      if (a.purpose === 'EXAM_FEE' && a.status === 'SUCCESS') {
        const k = `${a.applicantId}:${a.examCycleId}`;
        feeCount.set(k, (feeCount.get(k) ?? 0) + 1);
      }
    }
    const doubleCharged = Array.from(feeCount.values()).some((c) => c > 1);

    let debits = 0;
    let credits = 0;
    for (const e of this.ledger) {
      if (e.direction === 'DEBIT') debits += e.amountPaise;
      else credits += e.amountPaise;
    }
    const ledgerBalanced = debits === credits;

    return {
      ok: !doubleCharged && ledgerBalanced,
      checks: [
        { name: 'fee_charged_at_most_once', ok: !doubleCharged },
        { name: 'ledger_balanced', ok: ledgerBalanced }
      ]
    };
  }
}
