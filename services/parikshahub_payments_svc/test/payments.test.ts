import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { PaymentSimulator } from '@parikshahub/parikshahub_sim_payment_svc/simulator';
import { buildApp } from '../src/app.js';
import type { PaymentGatewayAdapter } from '../src/gateway.js';
import { PaymentsService } from '../src/service.js';
import { constantTimeEqual, hmacSha256Hex } from '@parikshahub/crypto';

function createSimAdapter(sim: PaymentSimulator, secret: string): PaymentGatewayAdapter {
  return {
    createOrder: async (params) => sim.createOrder(params),
    queryStatus: async (orderId) => sim.queryStatus(orderId),
    refund: async (params) => sim.refund(params),
    verifyCallbackSignature: (raw, sig) => constantTimeEqual(hmacSha256Hex(secret, raw), sig)
  };
}

describe('parikshahub_payments_svc (SC-01)', () => {
  it('handles gateway timeout, safe client retry, duplicate/late callbacks, and status disagreement with zero double charges', async () => {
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

    // 2. Client retries with a NEW Idempotency-Key -> reconciles active attempt -> settles once!
    const retry = await request(app)
      .post('/payments/fee')
      .set('x-principal-id', cand1)
      .set('Idempotency-Key', 'pay-req-2')
      .send({ applicationId: appId })
      .expect(201);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body.status).toBe('SUCCESS');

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

    // 4. Verify invariants: exactly 1 settlement event, balanced ledger (50000 paise), 1 charge at gateway sim
    expect(payments.getEmittedEvents()).toHaveLength(1);
    expect(payments.getEmittedEvents()[0]?.type).toBe('payment.fee.settled.v1');
    expect(payments.getLedger()).toHaveLength(2);
    expect(sim.getRequestsSummary().chargesByOrder[orderId]).toBe(1);

    const inv = await request(app).get('/internal/invariants').expect(200);
    expect(inv.body.ok).toBe(true);
  });

  it('takes zero-gateway path for waived applicants', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const sim = new PaymentSimulator({ clock, webhookSecret: 'sec' });
    const payments = new PaymentsService({
      clock,
      gateway: createSimAdapter(sim, 'sec')
    });
    const app = buildApp({
      serviceName: 'parikshahub_payments_svc',
      payments,
      logger: createLogger({ service: 'pay', level: 'silent' }),
      isReady: async () => true
    });

    const res = await request(app)
      .post('/payments/fee')
      .set('x-principal-id', '01950000-0000-7000-8000-000000000102')
      .set('x-waiver-approved', 'true')
      .send({ applicationId: '01950000-0000-7000-8000-000000000012' })
      .expect(201);

    expect(res.body.amountPaise).toBe(0);
    expect(res.body.status).toBe('SUCCESS');
    expect(sim.getRequestsSummary().totalOrders).toBe(0);
  });
});
