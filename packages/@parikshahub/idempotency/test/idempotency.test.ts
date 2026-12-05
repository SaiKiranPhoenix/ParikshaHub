import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { createHttpApp } from '@parikshahub/http';
import { InMemoryIdempotencyStore, idempotencyMiddleware } from '../src/index.js';

describe('@parikshahub/idempotency', () => {
  it('replays same response on repeat key, returns 422 on payload mismatch, and respects TTL', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const store = new InMemoryIdempotencyStore();
    let executions = 0;

    const { app, registerRoutes } = createHttpApp({
      serviceName: 'pay_test',
      clock,
      logger: createLogger({ service: 'pay_test', level: 'silent' })
    });

    registerRoutes((r) => {
      r.post(
        '/pay',
        idempotencyMiddleware({ store, clock, ttlMs: 60_000, required: true }),
        (req, res) => {
          executions += 1;
          res.status(201).json({ orderId: `ORD-${String(executions)}`, amount: req.body.amount });
        }
      );
    });

    const missing = await request(app).post('/pay').send({ amount: 50000 });
    expect(missing.status).toBe(400);

    const first = await request(app)
      .post('/pay')
      .set('Idempotency-Key', 'k-1')
      .send({ amount: 50000 });
    expect(first.status).toBe(201);
    expect(first.body.orderId).toBe('ORD-1');

    const replay = await request(app)
      .post('/pay')
      .set('Idempotency-Key', 'k-1')
      .send({ amount: 50000 });
    expect(replay.status).toBe(201);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.body.orderId).toBe('ORD-1');
    expect(executions).toBe(1);

    const mismatch = await request(app)
      .post('/pay')
      .set('Idempotency-Key', 'k-1')
      .send({ amount: 99999 });
    expect(mismatch.status).toBe(422);

    // Advance virtual clock past TTL -> executes fresh
    clock.advanceBy(61_000);
    const expired = await request(app)
      .post('/pay')
      .set('Idempotency-Key', 'k-1')
      .send({ amount: 50000 });
    expect(expired.status).toBe(201);
    expect(expired.body.orderId).toBe('ORD-2');
  });

  it('returns 409 when an identical key is currently in progress', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const store = new InMemoryIdempotencyStore();
    await store.acquire('POST:/pay:k-busy', 'hash-x', clock.nowMs(), 60_000);
    const second = await store.acquire('POST:/pay:k-busy', 'hash-x', clock.nowMs(), 60_000);
    expect(second.outcome).toBe('IN_PROGRESS');
  });
});
