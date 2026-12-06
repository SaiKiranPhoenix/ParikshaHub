import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { constantTimeEqual, hmacSha256Hex } from '@parikshahub/crypto';
import { createLogger } from '@parikshahub/telemetry';
import { PaymentSimulator } from '@parikshahub/parikshahub_sim_payment_svc/simulator';
import { buildApp } from '../src/app.js';
import type { PaymentGatewayAdapter } from '../src/gateway.js';
import { PaymentsService } from '../src/service.js';

function createSimAdapter(sim: PaymentSimulator, secret: string): PaymentGatewayAdapter {
  return {
    createOrder: async (params) => sim.createOrder(params),
    queryStatus: async (orderId) => sim.queryStatus(orderId),
    refund: async (params) => sim.refund(params),
    queryRefund: async (ref) => sim.queryRefund(ref),
    fetchSettlementReport: async (date) => sim.getSettlementReport(date),
    verifyCallbackSignature: (raw, sig) => constantTimeEqual(hmacSha256Hex(secret, raw), sig)
  };
}

const CYCLE_ID = '01950000-0000-7000-8000-000000000001';

describe('parikshahub_payments_svc (PAY-01..PAY-23 / SC-01)', () => {
  it('PAY-03..10/22: handles gateway timeout, safe client retry, duplicate/late callbacks, status disagreement, concurrent create attempts, and crash recovery', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const secret = 'test_secret';
    const sim = new PaymentSimulator({ clock, webhookSecret: secret });

    // Inject timeout on the first gateway call AND disagreement where callback says FAILED while status query says SUCCESS
    sim.updateSwitches({
      timeoutNextNCalls: 1,
      statusQueryDisagrees: true,
      forceOutcome: 'SUCCESS'
    });

    const payments = new PaymentsService({
      clock,
      gateway: createSimAdapter(sim, secret)
    });
    const app = buildApp({
      serviceName: 'parikshahub_payments_svc',
      payments,
      logger: createLogger({ service: 'pay', level: 'silent' }),
      isReady: async () => true
    });

    const cand1 = '01950000-0000-7000-8000-000000000101';
    const cand2 = '01950000-0000-7000-8000-000000000102';
    const appId = '01950000-0000-7000-8000-000000000011';

    // 1. First fee attempt hits gateway timeout -> returns 202 PENDING
    const first = await request(app)
      .post('/payments/fee')
      .set('x-principal-id', cand1)
      .set('Idempotency-Key', 'pay-req-1')
      .send({ applicationId: appId })
      .expect(202);
    expect(first.body.status).toBe('PENDING');
    const orderId = first.body.merchantOrderId;

    // 2. Concurrent client retries with distinct keys -> reconcile active attempt -> settle once
    const [retryA, retryB] = await Promise.all([
      request(app)
        .post('/payments/fee')
        .set('x-principal-id', cand1)
        .set('Idempotency-Key', 'pay-req-2a')
        .send({ applicationId: appId }),
      request(app)
        .post('/payments/fee')
        .set('x-principal-id', cand1)
        .set('Idempotency-Key', 'pay-req-2b')
        .send({ applicationId: appId })
    ]);
    expect(retryA.body.id).toBe(first.body.id);
    expect(retryB.body.id).toBe(first.body.id);
    expect(retryA.body.status).toBe('SUCCESS');

    // Ownership check (IDOR -> 403 for cand2) + PDF receipt check (PAY-20)
    await request(app)
      .get(`/payments/${first.body.id}`)
      .set('x-principal-id', cand2)
      .expect(403);
    const pdfRes = await request(app)
      .get(`/payments/${first.body.id}/receipt.pdf`)
      .set('x-principal-id', cand1)
      .expect(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.from(pdfRes.body as Uint8Array).subarray(0, 5).toString('ascii')).toBe('%PDF-');

    // 3. Duplicate callback arrives, and a 2nd callback arrives 1 hour later on virtual clock
    const cb1 = sim.buildCallbackPayload(orderId);
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', cb1.signature)
      .send(cb1.payload)
      .expect(200);

    clock.advanceBy(3_600_000); // +1 hour
    const cbLate = sim.buildCallbackPayload(orderId, 'FAILED');
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', cbLate.signature)
      .send(cbLate.payload)
      .expect(200);

    // Invalid signature rejected 401
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', '0'.repeat(64))
      .send(cbLate.payload)
      .expect(401);

    // 4. Crash between raw callback store & processing -> recovered by processPendingGatewayEvents (PAY-05/22)
    const cand3 = '01950000-0000-7000-8000-000000000103';
    const app3 = '01950000-0000-7000-8000-000000000013';
    const queuedCallbacks: unknown[] = [];
    payments.setCallbackQueuePublisher((msg) => {
      queuedCallbacks.push(msg);
      return Promise.resolve();
    });
    const third = await request(app)
      .post('/payments/fee')
      .set('x-principal-id', cand3)
      .set('Idempotency-Key', 'pay-req-3')
      .send({ applicationId: app3 })
      .expect(201);
    const cb3 = sim.buildCallbackPayload(third.body.merchantOrderId, 'SUCCESS');
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', cb3.signature)
      .send(cb3.payload)
      .expect(200);
    // Callback queued (not yet processed inline, simulating worker crash before ack)
    expect(queuedCallbacks).toHaveLength(1);
    expect(payments.getAttempt(third.body.id).status).toBe('PENDING');
    expect(await payments.processPendingGatewayEvents()).toBe(1);
    expect(payments.getAttempt(third.body.id).status).toBe('SUCCESS');

    // Verify invariants: 1 exam_fee settled per applicant, balanced ledger, 1 charge per order
    const inv = await request(app).get('/internal/invariants').expect(200);
    expect(inv.body.ok).toBe(true);
    expect(sim.getRequestsSummary().chargesByOrder[orderId]).toBe(1);
  });

  it('PAY-02/11..21: handles waived fee, duplicate capture refund, objection fee upheld/rejected & timeout refunds, late objections, finance console, and settlement reconciliation', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const secret = 'test_secret_2';
    const sim = new PaymentSimulator({ clock, webhookSecret: secret });
    const payments = new PaymentsService({
      clock,
      gateway: createSimAdapter(sim, secret),
      objectionCloseAtMs: clock.nowMs() + 60_000
    });
    const app = buildApp({
      serviceName: 'parikshahub_payments_svc',
      payments,
      logger: createLogger({ service: 'pay', level: 'silent' }),
      isReady: async () => true
    });

    const candWaived = '01950000-0000-7000-8000-000000000201';
    const candObj = '01950000-0000-7000-8000-000000000202';
    const financeId = '01950000-0000-7000-8000-000000000901';

    // 1. Waived path ₹0, zero gateway calls
    const waivedRes = await request(app)
      .post('/payments/fee')
      .set('x-principal-id', candWaived)
      .set('x-waiver-approved', 'true')
      .send({ applicationId: '01950000-0000-7000-8000-000000000021' })
      .expect(201);
    expect(waivedRes.body.amountPaise).toBe(0);
    expect(waivedRes.body.status).toBe('SUCCESS');
    expect(sim.getRequestsSummary().totalOrders).toBe(0);

    // 2. Duplicate capture detection (PAY-11): 2nd SUCCESS callback with different gatewayTxnId -> alert + refund
    const paidRes = await request(app)
      .post('/payments/fee')
      .set('x-principal-id', candObj)
      .set('Idempotency-Key', 'obj-exam-fee-1')
      .send({ applicationId: '01950000-0000-7000-8000-000000000022' })
      .expect(201);
    await payments.reconcileStaleAttempts(0, 'settle-paid');
    const secondTxnPayload = {
      gatewayEventId: 'evt-dup-cap-1',
      merchantOrderId: paidRes.body.merchantOrderId,
      gatewayTxnId: 'GW_TXN_EXTRA_CAPTURE',
      status: 'SUCCESS' as const,
      amountPaise: 50_000,
      occurredAt: clock.nowIso()
    };
    const dupRaw = JSON.stringify(secondTxnPayload);
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', hmacSha256Hex(secret, dupRaw))
      .send(secondTxnPayload)
      .expect(200);
    expect(payments.getAlerts().some((a) => a.alertType === 'DUPLICATE_CAPTURE')).toBe(true);
    expect(
      payments.getEmittedEvents().some((e) => e.type === 'payment.fee.refunded.v1')
    ).toBe(true);

    // 3. Objection fee ₹100 x 2 (PAY-12, PAY-13), refund timeout -> queryRefund recovery (PAY-14, PAY-15)
    const objCreate = await request(app)
      .post('/payments/objection-fee')
      .set('x-principal-id', candObj)
      .set('Idempotency-Key', 'obj-fee-1')
      .send({
        examCycleId: CYCLE_ID,
        items: [
          { shiftId: 'SHIFT_1', questionNo: 1, claimedAnswer: 'B' },
          { shiftId: 'SHIFT_1', questionNo: 2, claimedAnswer: 'C' }
        ]
      })
      .expect(201);
    expect(objCreate.body.attempt.amountPaise).toBe(20_000);
    expect(objCreate.body.lines).toHaveLength(2);

    const objCb = sim.buildCallbackPayload(objCreate.body.attempt.merchantOrderId, 'SUCCESS');
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', objCb.signature)
      .send(objCb.payload)
      .expect(200);
    expect(
      payments.getEmittedEvents().some((e) => e.type === 'payment.objection-fee.settled.v1')
    ).toBe(true);

    const lineUpheld = objCreate.body.lines[0].objectionFeeLineId;
    const lineRejected = objCreate.body.lines[1].objectionFeeLineId;

    // Inject refund gateway timeout on next refund call to prove PAY-15 queryRefund recovery
    sim.updateSwitches({ refundTimeoutNextN: 1 });
    await payments.handleBrokerEvent({
      id: '01950000-0000-7000-8000-00000000d001',
      type: 'answerkey.objection.decided.v1',
      version: 1,
      occurredAt: clock.nowIso(),
      producer: 'parikshahub_answerkey_svc',
      aggregateId: lineUpheld,
      aggregateVersion: 1,
      correlationId: 'obj-dec-1',
      causationId: null,
      traceparent: null,
      payload: {
        objectionId: '01950000-0000-7000-8000-00000000e101',
        objectionFeeLineId: lineUpheld,
        applicantId: candObj,
        examCycleId: CYCLE_ID,
        shiftId: 'SHIFT_1',
        questionNo: 1,
        outcome: 'UPHELD',
        decidedAt: clock.nowIso()
      }
    });
    await payments.handleBrokerEvent({
      id: '01950000-0000-7000-8000-00000000d002',
      type: 'answerkey.objection.decided.v1',
      version: 1,
      occurredAt: clock.nowIso(),
      producer: 'parikshahub_answerkey_svc',
      aggregateId: lineRejected,
      aggregateVersion: 1,
      correlationId: 'obj-dec-2',
      causationId: null,
      traceparent: null,
      payload: {
        objectionId: '01950000-0000-7000-8000-00000000e102',
        objectionFeeLineId: lineRejected,
        applicantId: candObj,
        examCycleId: CYCLE_ID,
        shiftId: 'SHIFT_1',
        questionNo: 2,
        outcome: 'REJECTED',
        decidedAt: clock.nowIso()
      }
    });

    const objRefundEvents = payments
      .getEmittedEvents()
      .filter((e) => e.type === 'payment.objection-fee.refunded.v1');
    expect(objRefundEvents).toHaveLength(1);
    expect(objRefundEvents[0]?.payload.objectionFeeLineId).toBe(lineUpheld);

    // 4. Late objection payment after window closes -> automatic refund once (PAY-16)
    clock.advanceBy(120_000);
    const lateObj = await request(app)
      .post('/payments/objection-fee')
      .set('x-principal-id', candWaived)
      .set('Idempotency-Key', 'obj-late-1')
      .send({
        examCycleId: CYCLE_ID,
        items: [{ shiftId: 'SHIFT_2', questionNo: 10, claimedAnswer: 'A' }]
      })
      .expect(201);
    const lateCb = sim.buildCallbackPayload(lateObj.body.attempt.merchantOrderId, 'SUCCESS');
    await request(app)
      .post('/payments/callback')
      .set('x-gateway-signature', lateCb.signature)
      .send(lateCb.payload)
      .expect(200);
    await payments.processPendingRefunds('late-refund');
    expect(
      payments
        .getRefunds()
        .some(
          (r) =>
            r.objectionFeeLineId === lateObj.body.lines[0].objectionFeeLineId &&
            r.status === 'REFUNDED' &&
            r.reason === 'LATE_OBJECTION_AFTER_WINDOW'
        )
    ).toBe(true);

    // 5. Finance console APIs + settlement reconciliation (PAY-18, PAY-19)
    await request(app)
      .get('/attempts')
      .set('x-principal-id', candObj)
      .set('x-principal-role', 'candidate')
      .expect(403);

    const finAttempts = await request(app)
      .get('/attempts')
      .set('x-principal-id', financeId)
      .set('x-principal-role', 'finance')
      .expect(200);
    expect(finAttempts.body.attempts.length).toBeGreaterThanOrEqual(4);

    const daily = await request(app)
      .get('/reports/daily')
      .set('x-principal-id', financeId)
      .set('x-principal-role', 'finance')
      .expect(200);
    expect(daily.body.waivedCount).toBe(1);
    expect(daily.body.grossCollectedPaise).toBe(80_000);

    const csv = await request(app)
      .get('/reports/daily.csv')
      .set('x-principal-id', financeId)
      .set('x-principal-role', 'finance')
      .expect(200);
    expect(csv.text).toContain('merchantOrderId');

    const recon = await request(app)
      .post('/reconcile/settlement-report')
      .set('x-principal-id', financeId)
      .set('x-principal-role', 'finance')
      .expect(200);
    expect(recon.body.mismatches).toEqual([]);
    expect(recon.body.matchedCount).toBe(3);

    const inv = await request(app).get('/internal/invariants').expect(200);
    expect(inv.body.ok).toBe(true);
  });
});
