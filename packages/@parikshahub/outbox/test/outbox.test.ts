import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import {
  AmqpOutboxPublisher,
  OutboxRelay,
  PgOutboxBatchRunner,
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

  it('publishes with confirm through AmqpOutboxPublisher', async () => {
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

    const mockChannel = {
      publish: (
        _ex: string,
        _rk: string,
        _body: Buffer,
        _opts: Record<string, unknown>,
        cb: (err: Error | null) => void
      ) => {
        cb(null);
        return true;
      }
    };
    const pub = new AmqpOutboxPublisher(mockChannel as any);
    await expect(pub.publishWithConfirm(env)).resolves.toBeUndefined();
  });

  it('claims, publishes, and marks rows published or retries with backoff in PgOutboxBatchRunner', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const executed: string[] = [];
    const client = {
      query: async (sqlText: string) => {
        executed.push(sqlText);
        if (sqlText.includes('FOR UPDATE OF o SKIP LOCKED')) {
          return {
            rows: [
              {
                seq: 1,
                id: '01950000-0000-7000-8000-000000000099',
                type: 'payment.fee.settled.v1',
                version: 1,
                occurred_at: clock.nowIso(),
                producer: 'payments',
                aggregate_id: 'agg-1',
                aggregate_version: 1,
                correlation_id: 'c1',
                causation_id: null,
                traceparent: null,
                payload: {},
                attempts: 0
              },
              {
                seq: 2,
                id: '01950000-0000-7000-8000-000000000100',
                type: 'payment.fee.settled.v1',
                version: 1,
                occurred_at: clock.nowIso(),
                producer: 'payments',
                aggregate_id: 'agg-2',
                aggregate_version: 1,
                correlation_id: 'c2',
                causation_id: null,
                traceparent: null,
                payload: {},
                attempts: 0
              }
            ]
          };
        }
        return { rows: [] };
      },
      release: () => undefined
    };

    const pool = {
      connect: async () => client,
      query: async () => ({
        rows: [{ pending_count: '1', oldest_occurred_at: clock.nowIso() }]
      })
    };

    let call = 0;
    const publisher = {
      publishWithConfirm: async () => {
        call += 1;
        if (call === 2) throw new Error('nack');
      }
    };

    const runner = new PgOutboxBatchRunner(pool as any, publisher, clock);
    const count = await runner.claimAndPublishBatch(10);
    expect(count).toBe(1);
    expect(executed.some((s) => s.includes('SET published_at'))).toBe(true);
    expect(executed.some((s) => s.includes('SET attempts'))).toBe(true);

    const stats = await runner.getStats();
    expect(stats.pendingCount).toBe(1);
    expect(stats.maxLagSeconds).toBe(0);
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
