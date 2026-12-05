import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import {
  OutboxRelay,
  enqueueOutboxEvent,
  type OutboxBatchRunner
} from '../src/index.js';

describe('@parikshahub/outbox', () => {
  it('enqueues event inside caller transaction client', async () => {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const mockClient = {
      query: async (text: string, values: unknown[] = []) => {
        queries.push({ text, values });
        return { rows: [], rowCount: 1 };
      }
    };

    const clock = new VirtualClock(1_765_000_000_000);
    const env = buildEventEnvelope({
      type: 'payment.fee.settled.v1',
      producer: 'payments',
      aggregateId: 'agg-1',
      aggregateVersion: 1,
      correlationId: 'corr-1',
      payload: {
        paymentAttemptId: '01950000-0000-7000-8000-000000000010',
        applicationId: '01950000-0000-7000-8000-000000000011',
        applicantId: '01950000-0000-7000-8000-000000000012',
        examCycleId: '01950000-0000-7000-8000-000000000001',
        amountPaise: 50_000,
        merchantOrderId: 'ORD-1',
        gatewayTxnId: 'TXN-1',
        settledAt: clock.nowIso()
      },
      clock
    });

    await enqueueOutboxEvent(mockClient as any, env);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.text).toContain('INSERT INTO outbox_events');
    expect(queries[0]?.values[0]).toBe(env.id);
  });

  it('tracks relay metrics and recovers after transient runner errors', async () => {
    let failOnce = true;
    const runner: OutboxBatchRunner = {
      claimAndPublishBatch: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error('broker down');
        }
        return 3;
      },
      getStats: async () => ({ pendingCount: 0, maxLagSeconds: 0 })
    };

    const relay = new OutboxRelay(runner);
    expect(await relay.tick()).toBe(0);
    expect(relay.getMetrics().failedTotal).toBe(1);

    expect(await relay.tick()).toBe(3);
    expect(relay.getMetrics().publishedTotal).toBe(3);
    expect(relay.getMetrics().pendingCount).toBe(0);
  });
});
