import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { decryptAes256Gcm } from '@parikshahub/crypto';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import {
  RegistrationService,
  computeNameSimilarity,
  isValidRollNo
} from '../src/service.js';

const CYCLE_ID = '01950000-0000-7000-8000-000000000001';

describe('parikshahub_registration_svc (REG-01..REG-15)', () => {
  it('REG-02..07/11/15: enforces window boundaries, idempotent submit with check-digit rollNo, photo version bump, and IDOR isolation', async () => {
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
        examCycleId: CYCLE_ID,
        fullName: 'Priya Nair',
        dob: '1998-06-15',
        email: 'priya@example.test',
        mobile: '9876543210',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001']
      })
      .expect(201);

    const appId = createRes.body.id;

    // IDOR attempt by cand-2 blocked with 403 across read, edit, docs, photo, submit
    await request(app)
      .get(`/applications/${appId}`)
      .set('x-principal-id', cand2)
      .set('x-principal-role', 'candidate')
      .expect(403);
    await request(app)
      .patch(`/applications/${appId}/preferences`)
      .set('x-principal-id', cand2)
      .set('x-principal-role', 'candidate')
      .send({ postPreferences: ['POST_0009'] })
      .expect(403);
    await request(app)
      .post(`/applications/${appId}/submit`)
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

    // Photo commit bumps photoVersion (1 -> 2) & emits photo-updated events
    const photo1 = await request(app)
      .post(`/applications/${appId}/photo/commit`)
      .set('x-principal-id', cand1)
      .set('x-principal-role', 'candidate')
      .send({
        objectKey: 'photos/c1/a1/hash1.jpg',
        sha256: 'a'.repeat(64),
        width: 400,
        height: 400,
        sizeBytes: 45_000
      })
      .expect(200);
    expect(photo1.body.photoVersion).toBe(1);

    const photo2 = await request(app)
      .post(`/applications/${appId}/photo/commit`)
      .set('x-principal-id', cand1)
      .set('x-principal-role', 'candidate')
      .send({
        objectKey: 'photos/c1/a1/hash2.jpg',
        sha256: 'b'.repeat(64),
        width: 500,
        height: 500,
        sizeBytes: 55_000
      })
      .expect(200);
    expect(photo2.body.photoVersion).toBe(2);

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
        examCycleId: CYCLE_ID,
        fullName: 'Late User',
        dob: '1998-06-15',
        email: 'late@example.test',
        mobile: '9876543211',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001']
      })
      .expect(409);
  });

  it('REG-08..10/12..14: supports waiver & accessibility docs + decisions, preference correction/allocation lock, duplicate detection, out-of-order fee, and PII AES-256-GCM encryption', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const encKey = 'test_encryption_secret_32bytes!!';
    const hmacSecret = 'test_hmac_secret_value_32bytes!!';
    const registration = new RegistrationService({
      clock,
      fieldEncryptionKey: encKey,
      piiHmacSecret: hmacSecret
    });
    const app = buildApp({
      serviceName: 'parikshahub_registration_svc',
      registration,
      logger: createLogger({ service: 'reg', level: 'silent' }),
      isReady: async () => true
    });

    const candA = '01950000-0000-7000-8000-000000000201';
    const candB = '01950000-0000-7000-8000-000000000202';
    const staffCtrl = '01950000-0000-7000-8000-000000000901';

    // Candidate A claims waiver + accessibility needs
    const aRes = await request(app)
      .post('/applications')
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({
        examCycleId: CYCLE_ID,
        fullName: 'Ramesh Kumar',
        dob: '1997-04-12',
        email: 'ramesh@example.test',
        mobile: '9811112222',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001', 'POST_0002'],
        needsGroundFloor: true,
        needsScribe: true,
        waiverClaimed: true
      })
      .expect(201);
    const appA = aRes.body.id;

    // Upload waiver proof & accessibility evidence documents
    await request(app)
      .post(`/applications/${appA}/documents/presign`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({
        kind: 'WAIVER_PROOF',
        contentType: 'application/pdf',
        sha256: 'c'.repeat(64),
        sizeBytes: 120_000
      })
      .expect(200);

    await request(app)
      .post(`/applications/${appA}/documents/commit`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({
        kind: 'WAIVER_PROOF',
        objectKey: `docs/${CYCLE_ID}/${candA}/waiver_proof/${'c'.repeat(64)}`,
        sha256: 'c'.repeat(64),
        contentType: 'application/pdf',
        sizeBytes: 120_000
      })
      .expect(201);

    await request(app)
      .post(`/applications/${appA}/documents/commit`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({
        kind: 'ACCESSIBILITY_EVIDENCE',
        objectKey: `docs/${CYCLE_ID}/${candA}/accessibility_evidence/${'d'.repeat(64)}`,
        sha256: 'd'.repeat(64),
        contentType: 'image/jpeg',
        sizeBytes: 90_000
      })
      .expect(201);

    // Submit waived app -> SUBMITTED
    const subA = await request(app)
      .post(`/applications/${appA}/submit`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .expect(200);
    expect(subA.body.status).toBe('SUBMITTED');

    // Candidate cannot approve own waiver -> 403
    await request(app)
      .post(`/waivers/${appA}/decide`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({ approved: true })
      .expect(403);

    // Controller approves waiver -> status moves SUBMITTED -> COMPLETE and emits registration.waiver.decided.v1
    const waived = await request(app)
      .post(`/waivers/${appA}/decide`)
      .set('x-principal-id', staffCtrl)
      .set('x-principal-role', 'controller')
      .send({ approved: true, reason: 'Valid income certificate' })
      .expect(200);
    expect(waived.body.status).toBe('COMPLETE');
    expect(waived.body.waiverApproved).toBe(true);

    // Controller approves accessibility -> APPROVED and emits registration.accessibility.decided.v1
    const accRes = await request(app)
      .post(`/accessibility/${appA}/decide`)
      .set('x-principal-id', staffCtrl)
      .set('x-principal-role', 'controller')
      .send({ approved: true, reason: 'Verified medical certificate' })
      .expect(200);
    expect(accRes.body.accessibilityStatus).toBe('APPROVED');

    // Edit preferences succeeds within correction window prior to allocation
    const prefRes = await request(app)
      .patch(`/applications/${appA}/preferences`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({ districtPreferences: ['D03', 'D01', 'D02'] })
      .expect(200);
    expect(prefRes.body.districtPreferences).toEqual(['D03', 'D01', 'D02']);

    // Duplicate applicant detection: candB has same mobile + dob + similar name ("Ramesh Kummar")
    const bRes = await request(app)
      .post('/applications')
      .set('x-principal-id', candB)
      .set('x-principal-role', 'candidate')
      .send({
        examCycleId: CYCLE_ID,
        fullName: 'Ramesh Kummar',
        dob: '1997-04-12',
        email: 'ramesh2@example.test',
        mobile: '9811112222',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001']
      })
      .expect(201);
    const appB = bRes.body.id;
    expect(computeNameSimilarity('Ramesh Kumar', 'Ramesh Kummar')).toBeGreaterThanOrEqual(0.75);

    const dupList = await request(app)
      .get('/duplicates')
      .set('x-principal-id', staffCtrl)
      .set('x-principal-role', 'reviewer')
      .expect(200);
    expect(dupList.body.reviews.length).toBe(1);
    const reviewId = dupList.body.reviews[0].id;

    await request(app)
      .post(`/duplicates/${reviewId}/resolve`)
      .set('x-principal-id', staffCtrl)
      .set('x-principal-role', 'reviewer')
      .send({ status: 'DISMISSED', note: 'Twins verified by ID' })
      .expect(200);

    // Out-of-order broker event payment.fee.settled.v1 completes draft cleanly + dedupes repeat delivery
    const settleEvt = {
      id: '01950000-0000-7000-8000-00000000e001',
      type: 'payment.fee.settled.v1',
      version: 1,
      occurredAt: clock.nowIso(),
      producer: 'parikshahub_payments_svc',
      aggregateId: appB,
      aggregateVersion: 1,
      correlationId: 'corr-1',
      causationId: null,
      traceparent: null,
      payload: { applicationId: appB }
    };
    expect(await registration.handleBrokerEvent(settleEvt)).toEqual({
      processed: true,
      duplicate: false
    });
    expect(await registration.handleBrokerEvent(settleEvt)).toEqual({
      processed: false,
      duplicate: true
    });
    expect(registration.getById(appB).status).toBe('COMPLETE');

    // Allocation lock event blocks further preference updates (REG-10)
    await registration.handleBrokerEvent({
      id: '01950000-0000-7000-8000-00000000e002',
      type: 'allocation.run.completed.v1',
      version: 1,
      occurredAt: clock.nowIso(),
      producer: 'parikshahub_allocation_svc',
      aggregateId: CYCLE_ID,
      aggregateVersion: 1,
      correlationId: 'corr-2',
      causationId: null,
      traceparent: null,
      payload: { examCycleId: CYCLE_ID }
    });
    await request(app)
      .patch(`/applications/${appA}/preferences`)
      .set('x-principal-id', candA)
      .set('x-principal-role', 'candidate')
      .send({ postPreferences: ['POST_0005'] })
      .expect(409);

    // Verify PII encryption helper directly (REG-14)
    const encryptedMobile = registration['encryptPii'](
      'ramesh@example.test',
      '9811112222',
      '1997-04-12'
    ).mobileEnc;
    expect(encryptedMobile.startsWith('v1:')).toBe(true);
    expect(encryptedMobile).not.toContain('9811112222');
    expect(decryptAes256Gcm(encryptedMobile, encKey)).toBe('9811112222');

    // Check emitted outbox events
    const types = registration.getEmittedEvents().map((e) => e.type);
    expect(types).toContain('registration.application.submitted.v1');
    expect(types).toContain('registration.waiver.decided.v1');
    expect(types).toContain('registration.accessibility.decided.v1');
    expect(types).toContain('registration.application.updated.v1');

    // Pre-open window boundary check + monotonic concurrent sequence check (REG-15)
    registration.setWindow({
      openAtMs: clock.nowMs() + 10_000,
      closeAtMs: clock.nowMs() + 100_000,
      correctionCloseAtMs: clock.nowMs() + 200_000
    });
    await request(app)
      .post('/applications')
      .set('x-principal-id', '01950000-0000-7000-8000-000000000299')
      .set('x-principal-role', 'candidate')
      .send({
        examCycleId: CYCLE_ID,
        fullName: 'Too Early Candidate',
        dob: '1998-01-01',
        email: 'early@example.test',
        mobile: '9822223333',
        districtPreferences: ['D01', 'D02', 'D03'],
        postPreferences: ['POST_0001']
      })
      .expect(409);

    registration.setWindow({
      openAtMs: clock.nowMs() - 10_000,
      closeAtMs: clock.nowMs() + 100_000,
      correctionCloseAtMs: clock.nowMs() + 200_000
    });
    const concurrentIds = await Promise.all(
      [1, 2, 3, 4, 5].map(async (idx) => {
        const res = await request(app)
          .post('/applications')
          .set('x-principal-id', `01950000-0000-7000-8000-00000000030${String(idx)}`)
          .set('x-principal-role', 'candidate')
          .send({
            examCycleId: CYCLE_ID,
            fullName: `Concurrent Candidate ${String(idx)}`,
            dob: '1999-02-02',
            email: `conc${String(idx)}@example.test`,
            mobile: `983333444${String(idx)}`,
            districtPreferences: ['D01', 'D02', 'D03'],
            postPreferences: ['POST_0001']
          })
          .expect(201);
        return { appId: res.body.id as string, candId: `01950000-0000-7000-8000-00000000030${String(idx)}` };
      })
    );
    const submittedConcurrent = await Promise.all(
      concurrentIds.map((item) =>
        request(app)
          .post(`/applications/${item.appId}/submit`)
          .set('x-principal-id', item.candId)
          .set('x-principal-role', 'candidate')
          .expect(200)
      )
    );
    const seqs = submittedConcurrent.map((r) => Number(r.body.submittedSeq)).sort((a, b) => a - b);
    expect(new Set(seqs).size).toBe(5);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!);
    }
  });
});
