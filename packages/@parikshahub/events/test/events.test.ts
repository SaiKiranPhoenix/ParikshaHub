import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import {
  EVENTS_EXCHANGE,
  buildEventEnvelope,
  dlqName,
  parseTypedEvent,
  queueName,
  retryQueueName,
  validateEventEnvelope
} from '../src/index.js';

describe('@parikshahub/events', () => {
  it('builds and validates a typed event envelope using VirtualClock', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const env = buildEventEnvelope({
      type: 'payment.fee.settled.v1',
      producer: 'parikshahub_payments_svc',
      aggregateId: '01950000-0000-7000-8000-000000000010',
      aggregateVersion: 2,
      correlationId: 'corr-123',
      payload: {
        paymentAttemptId: '01950000-0000-7000-8000-000000000010',
        applicationId: '01950000-0000-7000-8000-000000000011',
        applicantId: '01950000-0000-7000-8000-000000000012',
        examCycleId: '01950000-0000-7000-8000-000000000001',
        amountPaise: 50_000,
        merchantOrderId: 'ORD-001',
        gatewayTxnId: 'GW-999',
        settledAt: clock.nowIso()
      },
      clock
    });

    expect(env.version).toBe(1);
    expect(env.occurredAt).toBe('2025-12-06T05:46:40.000Z');
    const validated = validateEventEnvelope(env);
    expect(validated.id).toBe(env.id);

    const typed = parseTypedEvent('payment.fee.settled.v1', env);
    expect(typed.payload.amountPaise).toBe(50_000);
  });

  it('derives standard RabbitMQ topology names', () => {
    expect(EVENTS_EXCHANGE).toBe('parikshahub.events');
    const q = queueName('scoring', 'sheet-reader');
    expect(q).toBe('scoring.sheet-reader');
    expect(retryQueueName(q, 1)).toBe('scoring.sheet-reader.retry.1');
    expect(dlqName(q)).toBe('scoring.sheet-reader.dlq');
  });
});
