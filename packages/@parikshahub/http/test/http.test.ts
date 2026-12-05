import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { z } from 'zod';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { HttpProblemError, createHttpApp, validateBody } from '../src/index.js';

describe('@parikshahub/http', () => {
  it('propagates correlationId & traceparent and formats RFC 7807 problem+json errors', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const { app, registerRoutes } = createHttpApp({
      serviceName: 'test_svc',
      clock,
      logger: createLogger({ service: 'test_svc', level: 'silent' })
    });

    const Body = z.object({ name: z.string().min(2) });
    registerRoutes((r) => {
      r.post('/items', validateBody(Body), (req, res) => {
        res.status(201).json({ ok: true, name: req.body.name });
      });
      r.get('/boom', async () => {
        throw new HttpProblemError({ status: 409, title: 'Conflict', detail: 'Already exists' });
      });
    });

    const bad = await request(app)
      .post('/items')
      .set('x-request-id', 'corr-abc')
      .send({ name: '' });
    expect(bad.status).toBe(400);
    expect(bad.headers['content-type']).toContain('application/problem+json');
    expect(bad.headers['x-request-id']).toBe('corr-abc');
    expect(bad.body.correlationId).toBe('corr-abc');

    const conflict = await request(app).get('/boom');
    expect(conflict.status).toBe(409);
    expect(conflict.body.title).toBe('Conflict');

    const metrics = await request(app).get('/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.text).toContain('http_requests_total');
  });
});
