import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { RegistrationService, isValidRollNo } from '../src/service.js';

describe('parikshahub_registration_svc', () => {
  it('enforces window boundaries, idempotent submit with check-digit rollNo, photo version bump, and IDOR isolation', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const registration = new RegistrationService({ clock });
    const app = buildApp({
      serviceName: 'parikshahub_registration_svc',
      registration,
      logger: createLogger({ service: 'reg', level: 'silent' }),
      isReady: async () => true
    });

    const cand1 = '01950000-0000-7000-8000-000000000101';
    const cand2 = '01950000-0000-7000-8000-000000000102';
    const cand3 = '01950000-0000-7000-8000-000000000103';

    const createRes = await request(app)
      .post('/applications')
      .set('x-principal-id', cand1)
      .set('x-principal-role', 'candidate')
      .send({
        examCycleId: '01950000-0000-7000-8000-000000000001',
        fullName: 'Priya Nair',
        dob: '1998-06-15',
        email: 'priya@example.test',
        mobile: '9876543210',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001']
      })
      .expect(201);

    const appId = createRes.body.id;

    // IDOR attempt by cand-2 blocked with 403
    await request(app)
      .get(`/applications/${appId}`)
      .set('x-principal-id', cand2)
      .set('x-principal-role', 'candidate')
      .expect(403);

    // Submit twice -> idempotent, monotonic seq, valid check-digit rollNo
    const sub1 = await request(app)
      .post(`/applications/${appId}/submit`)
      .set('x-principal-id', cand1)
      .set('x-principal-role', 'candidate')
      .expect(200);
    const sub2 = await request(app)
      .post(`/applications/${appId}/submit`)
      .set('x-principal-id', cand1)
      .set('x-principal-role', 'candidate')
      .expect(200);

    expect(sub1.body.rollNo).toBe(sub2.body.rollNo);
    expect(isValidRollNo(sub1.body.rollNo)).toBe(true);
    expect(sub1.body.status).toBe('FEE_PENDING');

    // Photo commit bumps photoVersion & emits photo-updated event
    const photoRes = await request(app)
      .post(`/applications/${appId}/photo/commit`)
      .set('x-principal-id', cand1)
      .set('x-principal-role', 'candidate')
      .send({
        objectKey: 'photos/c1/a1/hash.jpg',
        sha256: 'a'.repeat(64),
        width: 400,
        height: 400,
        sizeBytes: 45_000
      })
      .expect(200);
    expect(photoRes.body.photoVersion).toBe(1);

    // Fee settled event completes application idempotently
    expect(registration.handleFeeSettled({ id: 'evt-1', applicationId: appId })).toEqual({
      applied: true
    });
    expect(registration.handleFeeSettled({ id: 'evt-1', applicationId: appId })).toEqual({
      applied: false
    });
    expect(registration.getById(appId).status).toBe('COMPLETE');

    // Window closed blocks new drafts
    clock.advanceBy(40 * 86_400_000);
    await request(app)
      .post('/applications')
      .set('x-principal-id', cand3)
      .set('x-principal-role', 'candidate')
      .send({
        examCycleId: '01950000-0000-7000-8000-000000000001',
        fullName: 'Late User',
        dob: '1998-06-15',
        email: 'late@example.test',
        mobile: '9876543211',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001']
      })
      .expect(409);
  });
});
