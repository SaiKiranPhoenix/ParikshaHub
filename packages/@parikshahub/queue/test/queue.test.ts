import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { DLX_EXCHANGE, RETRY_EXCHANGE } from '@parikshahub/events';
import {
  PermanentError,
  QueueWorker,
  computeRetryDelayMs,
  type WorkerChannelAdapter
} from '../src/index.js';

function createMockChannel() {
  const published: Array<{ exchange: string; routingKey: string; options: any }> = [];
  const acked: unknown[] = [];
  let onMessageCb: ((msg: any) => void) | null = null;

  const adapter: WorkerChannelAdapter = {
    prefetch: async () => undefined,
    consume: async (_queue, cb) => {
      onMessageCb = cb;
      return { consumerTag: 'tag-1' };
    },
    cancel: async () => undefined,
    ack: (m) => {
      acked.push(m);
    },
    publish: (exchange, routingKey, _content, options) => {
      published.push({ exchange, routingKey, options });
      return true;
    }
  };

  return {
    adapter,
    published,
    acked,
    deliver: (payload: unknown, headers: Record<string, unknown> = {}) => {
      const content =
        typeof payload === 'string' ? Buffer.from(payload) : Buffer.from(JSON.stringify(payload));
      onMessageCb?.({
        content,
        fields: { routingKey: 'test.event.v1' },
        properties: { headers, correlationId: 'corr-1' }
      });
    }
  };
}

describe('@parikshahub/queue', () => {
  it('routes PermanentError directly to DLQ with reason headers', async () => {
    const ch = createMockChannel();
    const clock = new VirtualClock(1_765_000_000_000);
    const worker = new QueueWorker(ch.adapter, {
      queue: 'scanning.omr',
      clock,
      handler: async () => {
        throw new PermanentError('corrupt TIFF header');
      }
    });

    await worker.start();
    ch.deliver({ sheetId: 's1' });
    await Promise.resolve();
    await Promise.resolve();

    expect(ch.acked).toHaveLength(1);
    expect(ch.published).toHaveLength(1);
    expect(ch.published[0]?.exchange).toBe(DLX_EXCHANGE);
    expect(ch.published[0]?.routingKey).toBe('scanning.omr.dlq');
    expect(ch.published[0]?.options.headers['x-failure-reason']).toContain('corrupt TIFF header');
    expect(worker.getMetrics().dlqTotal).toBe(1);
  });

  it('routes retryable errors through exponential retry tiers then DLQ after maxRetries', async () => {
    const ch = createMockChannel();
    const clock = new VirtualClock(1_765_000_000_000);
    const worker = new QueueWorker(ch.adapter, {
      queue: 'scoring.worker',
      maxRetries: 3,
      clock,
      handler: async () => {
        throw new Error('temporary DB connection reset');
      }
    });

    await worker.start();
    ch.deliver({ sheetId: 's1' }, {});
    await new Promise((r) => setTimeout(r, 10));
    expect(ch.published[0]?.exchange).toBe(RETRY_EXCHANGE);
    expect(ch.published[0]?.routingKey).toBe('scoring.worker.retry.1');

    ch.deliver({ sheetId: 's1' }, { 'x-retry-attempt': 3 });
    await new Promise((r) => setTimeout(r, 10));
    expect(ch.published[1]?.exchange).toBe(DLX_EXCHANGE);
    expect(ch.published[1]?.routingKey).toBe('scoring.worker.dlq');
  });

  it('computes jittered retry delays within bounds and supports drain', async () => {
    const delay = computeRetryDelayMs(2, [5000, 30000, 300000], 0.2, () => 0.5);
    expect(delay).toBe(30000);

    const ch = createMockChannel();
    const clock = new VirtualClock(1_765_000_000_000);
    let releaseHandler!: () => void;
    const worker = new QueueWorker(ch.adapter, {
      queue: 'admitcard.render.bulk',
      clock,
      handler: async () => {
        await new Promise<void>((resolve) => {
          releaseHandler = resolve;
        });
      }
    });

    await worker.start();
    ch.deliver({ ok: true });
    let drained = false;
    const drainPromise = worker.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    releaseHandler();
    await drainPromise;
    expect(drained).toBe(true);
  });
});
