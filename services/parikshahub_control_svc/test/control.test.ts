import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { ControlService } from '../src/service.js';

describe('parikshahub_control_svc', () => {
  it('supports virtual clock set, freeze, advance, and blocks mutations when disabled', async () => {
    const control = new ControlService({ allowVirtualClock: true, initialClockMs: 1_765_000_000_000 });
    const app = buildApp({
      serviceName: 'parikshahub_control_svc',
      control,
      logger: createLogger({ service: 'ctl', level: 'silent' }),
      isReady: async () => true
    });

    await request(app).post('/clock/freeze').expect(200);
    const setRes = await request(app)
      .post('/clock/set')
      .send({ nowMs: 1_765_000_010_000, frozen: true, reason: 'test' })
      .expect(200);
    expect(setRes.body.nowMs).toBe(1_765_000_010_000);

    const advRes = await request(app)
      .post('/clock/advance')
      .send({ deltaMs: 5_000 })
      .expect(200);
    expect(advRes.body.nowMs).toBe(1_765_000_015_000);

    const strictControl = new ControlService({ allowVirtualClock: false });
    const strictApp = buildApp({
      serviceName: 'parikshahub_control_svc',
      control: strictControl,
      logger: createLogger({ service: 'ctl', level: 'silent' }),
      isReady: async () => true
    });
    const forbidden = await request(strictApp).post('/clock/advance').send({ deltaMs: 1000 });
    expect(forbidden.status).toBe(403);
  });

  it('serves reference catalogue (30 districts, 450 centres, 3200 posts, 40 depts) and deterministic seed', async () => {
    const control = new ControlService({ allowVirtualClock: true, initialClockMs: 1_765_000_000_000 });
    const app = buildApp({
      serviceName: 'parikshahub_control_svc',
      control,
      logger: createLogger({ service: 'ctl', level: 'silent' }),
      isReady: async () => true
    });

    const inv = await request(app).get('/internal/invariants').expect(200);
    expect(inv.body.ok).toBe(true);

    const s1 = await request(app).post('/seed').send({ scale: 'small', seed: 42 }).expect(201);
    const s2 = await request(app).post('/seed').send({ scale: 'small', seed: 42 }).expect(201);
    expect(s1.body.datasetHash).toBe(s2.body.datasetHash);
    expect(s1.body.applicantCount).toBe(1000);

    const initialFlags = await request(app).get('/flags').expect(200);
    expect(initialFlags.body).toMatchObject({ maintenanceMode: false, readOnlyMode: false });

    const updatedFlags = await request(app)
      .post('/flags')
      .send({ maintenanceMode: true, readOnlyMode: true, reason: 'Scheduled cutover' })
      .expect(200);
    expect(updatedFlags.body).toMatchObject({
      maintenanceMode: true,
      readOnlyMode: true,
      reason: 'Scheduled cutover'
    });
  });
});
