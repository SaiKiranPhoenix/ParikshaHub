import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { findJwkByKid, jwkToPublicKeyPem, verifyEd25519 } from '@parikshahub/crypto';
import { buildEventEnvelope } from '@parikshahub/events';
import { PermanentError, RetryableError } from '@parikshahub/queue';
import type { ObjectStorage } from '@parikshahub/storage';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { AdmitCardService, type CandidateCardInput } from '../src/service.js';

const EXAM_CYCLE_ID = '01950000-0000-7000-8000-000000000001';

function makeCandidate(i: number, overrides: Partial<CandidateCardInput> = {}): CandidateCardInput {
  return {
    examCycleId: EXAM_CYCLE_ID,
    applicantId: `01950000-0000-7000-8000-${String(i).padStart(12, '0')}`,
    rollNo: `SSRB26${String(i).padStart(7, '0')}1`,
    fullName: `Candidate ${String(i)}`,
    centreCode: 'D01-C01',
    centreName: 'Saptagiri Govt College',
    shiftId: 'SHIFT_1',
    seatNo: `S-${String(i)}`,
    assignmentVersion: 1,
    photoVersion: 1,
    detailsVersion: 1,
    templateVersion: 1,
    ...overrides
  };
}

describe('parikshahub_admitcard_svc (SC-03..06, ADM-01..22)', () => {
  it('renders PDF + Ed25519 QR token and completes run cleanly when a worker crashes mid-partition (SC-04)', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const svc = new AdmitCardService({ clock });
    const candidates = Array.from({ length: 12 }, (_, i) => makeCandidate(i + 1));

    const { run, partitions } = svc.startBulkRun(EXAM_CYCLE_ID, candidates, 4);
    expect(partitions).toHaveLength(3);

    const p0 = svc.claimNextPartition(run.id, 'worker-1', 30_000);
    expect(p0).not.toBeNull();
    if (p0) await svc.processPartition(p0.id, 'worker-1', 'corr-1');

    const p1 = svc.claimNextPartition(run.id, 'worker-1', 30_000);
    expect(p1).not.toBeNull();
    if (p1) {
      const partial = await svc.processPartition(p1.id, 'worker-1', 'corr-1', {
        crashAfterItems: 2
      });
      expect(partial.completed).toBe(false);
    }

    clock.advanceBy(31_000);
    expect(svc.sweepExpiredLeases(run.id)).toBe(1);

    let next = svc.claimNextPartition(run.id, 'worker-2', 30_000);
    while (next) {
      await svc.processPartition(next.id, 'worker-2', 'corr-2');
      next = svc.claimNextPartition(run.id, 'worker-2', 'corr-2');
    }

    const finalRun = svc.getRun(run.id);
    expect(finalRun.status).toBe('COMPLETED');
    expect(finalRun.issuedCount).toBe(12);
    expect(svc.checkInvariants().ok).toBe(true);

    const card = svc.getIssuedCardForCandidate(candidates[0]!.applicantId, EXAM_CYCLE_ID);
    expect(card).toBeDefined();
    if (card) {
      const pdf = svc.getStoredPdf(card.objectKey);
      expect(pdf?.subarray(0, 4).toString()).toBe('%PDF');

      const [payloadB64, sigB64] = card.qrToken.split('.');
      const jwk = findJwkByKid(svc.getJwks(), 'admit-kid-1');
      expect(jwk).toBeDefined();
      if (jwk && payloadB64 && sigB64) {
        expect(verifyEd25519(payloadB64, sigB64, jwkToPublicKeyPem(jwk))).toBe(true);
      }
    }
  });

  it('ADM-10/11/12/13/14/15/18/19: urgent lane bypasses 1-lakh bulk backlog, photo collapse, cancel-before-regen, withdraw, IDOR/presign ETA, pause/resume/schedule, bilingual', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const svc = new AdmitCardService({ clock });
    const app = buildApp({
      serviceName: 'parikshahub_admitcard_svc',
      admitCard: svc,
      logger: createLogger({ service: 'adm_test' }),
      isReady: () => Promise.resolve(true)
    });

    // 1. Seed a 1,00,000 (1 lakh) bulk backlog without executing bulk partitions yet
    const bulkCandidates = Array.from({ length: 100_000 }, (_, i) => makeCandidate(i + 1));
    const bulkRunRes = svc.startBulkRun(EXAM_CYCLE_ID, bulkCandidates, 5_000);
    expect(bulkRunRes.partitions).toHaveLength(20);
    expect(svc.getMetrics().bulkQueueDepth).toBe(100_000);

    // Candidate sees QUEUED + progress/ETA instead of rendering on GET /admitcards/me (SC-06)
    const candA = makeCandidate(100_001, { language: 'bilingual', templateVersion: 2 });
    const notReadyMe = await request(app)
      .get('/admitcards/me')
      .set('x-principal-id', candA.applicantId)
      .set('x-exam-cycle-id', EXAM_CYCLE_ID)
      .expect(200);
    expect((notReadyMe.body as { state: string }).state).toBe('QUEUED');

    // 2. Photo updates on urgent lane: enqueue v1, v2, v3 -> previous queued collapse, latest wins & finishes despite 1L bulk backlog (ADM-10, ADM-11)
    const j1 = await svc.enqueueUrgentRender(candA, 'photo_update_1', 'c1');
    const j2 = await svc.enqueueUrgentRender({ ...candA, photoVersion: 2 }, 'photo_update_2', 'c2');
    const j3 = await svc.enqueueUrgentRender({ ...candA, photoVersion: 3 }, 'photo_update_3', 'c3');

    const j1Result = await svc.processUrgentJob(j1.id, 'c1');
    expect(j1Result.status).toBe('COLLAPSED');
    const j2Result = await svc.processUrgentJob(j2.id, 'c2');
    expect(j2Result.status).toBe('COLLAPSED');
    const j3Result = await svc.processUrgentJob(j3.id, 'c3');
    expect(j3Result.status).toBe('DONE');

    const cardV1 = svc.getIssuedCardForCandidate(candA.applicantId, EXAM_CYCLE_ID);
    expect(cardV1?.language).toBe('bilingual');
    expect(cardV1?.templateVersion).toBe(2);

    // 3. Candidate download endpoint IDOR protection (ADM-14)
    await request(app)
      .get(`/admitcards/${candA.applicantId}/download`)
      .set('x-principal-id', makeCandidate(999).applicantId)
      .expect(403);
    const readyRes = await request(app)
      .get(`/admitcards/${candA.applicantId}/download`)
      .set('x-principal-id', candA.applicantId)
      .expect(200);
    expect((readyRes.body as { state: string; downloadUrl: string }).state).toBe('READY');

    // 4. Seat release / centre cancel invalidates old card IMMEDIATELY BEFORE new card exists (ADM-12)
    await svc.consumeDomainEvent(
      buildEventEnvelope({
        type: 'allocation.centre.cancelled.v1',
        producer: 'parikshahub_allocation_svc',
        aggregateId: '01950000-0000-7000-8100-000000000001',
        aggregateVersion: 1,
        correlationId: 'cancel-1',
        clock,
        payload: {
          examCycleId: EXAM_CYCLE_ID,
          centreId: '01950000-0000-7000-8100-000000000001',
          runId: '01950000-0000-7000-8200-000000000001',
          affectedApplicantIds: [candA.applicantId],
          reason: 'Flooding',
          cancelledAt: clock.nowIso()
        }
      })
    );
    expect(svc.getIssuedCardForCandidate(candA.applicantId, EXAM_CYCLE_ID)).toBeUndefined();
    const superMe = await request(app)
      .get('/admitcards/me')
      .set('x-principal-id', candA.applicantId)
      .set('x-exam-cycle-id', EXAM_CYCLE_ID)
      .expect(200);
    expect((superMe.body as { state: string }).state).toBe('SUPERSEDED');

    // Reassign event triggers urgent regen -> new version issued cleanly
    const assignedEvt = buildEventEnvelope({
      type: 'allocation.seat.assigned.v1',
      producer: 'parikshahub_allocation_svc',
      aggregateId: candA.applicantId,
      aggregateVersion: 2,
      correlationId: 'reassign-1',
      clock,
      payload: {
        runId: '01950000-0000-7000-8200-000000000001',
        examCycleId: EXAM_CYCLE_ID,
        applicantId: candA.applicantId,
        applicationId: '01950000-0000-7000-8300-000000000001',
        rollNo: candA.rollNo,
        centreId: '01950000-0000-7000-8100-000000000002',
        centreCode: 'D02-C01',
        districtCode: 'D02',
        shiftId: 'SHIFT_2',
        seatId: '01950000-0000-7000-8400-000000000001',
        seatNo: 'SHIFT_2-S0009',
        seatClass: 'STANDARD',
        overflow: true,
        supersedesAssignmentId: '01950000-0000-7000-8500-000000000001'
      }
    });
    await svc.consumeDomainEvent(assignedEvt);

    // 5. Withdraw flow (ADM-13)
    await request(app)
      .post(`/cards/${candA.applicantId}/withdraw`)
      .send({ examCycleId: EXAM_CYCLE_ID, reason: 'Duplicate impersonation' })
      .expect(200);
    expect(
      svc.getEmittedEvents().some(
        (e) =>
          e.type === 'admitcard.card.invalidated.v1' &&
          (e.payload as { status?: string }).status === 'WITHDRAWN'
      )
    ).toBe(true);

    // 6. Scheduled start + pause/resume/cancel (ADM-18)
    const futureIso = '2026-12-06T00:00:00.000Z'; // > clock's 2025-12-06
    const sched = await svc.startBulkRunAsync(
      EXAM_CYCLE_ID,
      [makeCandidate(200_001)],
      10,
      { scheduledStartAt: futureIso }
    );
    expect(sched.run.status).toBe('SCHEDULED');
    expect(svc.claimNextPartition(sched.run.id, 'w-sched')).toBeNull();
    await request(app).post(`/runs/${sched.run.id}/pause`).send({}).expect(200);
    expect(svc.getRun(sched.run.id).status).toBe('PAUSED');
    await request(app).post(`/runs/${sched.run.id}/resume`).send({}).expect(200);
    await request(app).post(`/runs/${sched.run.id}/cancel`).send({}).expect(200);
    expect(svc.getRun(sched.run.id).status).toBe('CANCELLED');
  });

  it('ADM-16/17/22: storage back-pressure opens CircuitBreaker & poison missing-photo cards move to DLQ', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    let failStorage = true;
    const fakeStorage = {
      putBuffer: async () => {
        if (failStorage) throw new Error('MinIO S3 timeout');
      },
      getPresignedGetUrl: async () => 'https://minio.local/presigned'
    } as unknown as ObjectStorage;

    const svc = new AdmitCardService({
      clock,
      storage: fakeStorage,
      storageFailureThreshold: 2,
      storageCooldownMs: 5_000
    });
    const goodCand = makeCandidate(300_001);

    // Two storage failures open circuit breaker cleanly (ADM-16)
    await expect(svc.issueSingleCard(goodCand, 'bp-1')).rejects.toThrow(RetryableError);
    await expect(svc.issueSingleCard(goodCand, 'bp-2')).rejects.toThrow(RetryableError);
    expect(svc.getMetrics().storageCircuitState).toBe('OPEN');

    // Immediate call while circuit OPEN returns fast RetryableError without hitting storage
    await expect(svc.issueSingleCard(goodCand, 'bp-3')).rejects.toThrow('circuit open');

    // Recover storage after cooldown -> HALF_OPEN -> CLOSED
    failStorage = false;
    clock.advanceBy(6_000);
    const issued = await svc.issueSingleCard(goodCand, 'bp-4');
    expect(issued.status).toBe('ISSUED');
    expect(svc.getMetrics().storageCircuitState).toBe('CLOSED');

    // Poison card missing photo -> PermanentError + recorded in DLQ (ADM-17)
    const poisonJob = await svc.enqueueUrgentRender(
      makeCandidate(300_002, { photoVersion: 0, missingPhoto: true }),
      'poison_test',
      'dlq-1'
    );
    await expect(svc.processUrgentJob(poisonJob.id, 'dlq-1')).rejects.toThrow(PermanentError);
    expect(svc.getDlqJobs()).toHaveLength(1);
    expect(svc.getMetrics().dlqTotal).toBe(1);
  });

  it('ADM-21 property-based: random worker kills, lease expiries & redeliveries never yield gaps or duplicate issued cards', async () => {
    const seqArb = fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 4, maxLength: 10 });

    await fc.assert(
      fc.asyncProperty(seqArb, async (crashPoints) => {
        const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
        const svc = new AdmitCardService({ clock });
        const candidates = Array.from({ length: 6 }, (_, i) => makeCandidate(400_000 + i));
        const { run } = svc.startBulkRun(EXAM_CYCLE_ID, candidates, 2);

        for (let step = 0; step < crashPoints.length; step++) {
          const p = svc.claimNextPartition(run.id, `w-${String(step)}`, 5_000);
          if (!p) break;
          await svc.processPartition(p.id, `w-${String(step)}`, `corr-${String(step)}`, {
            crashAfterItems: crashPoints[step] === 0 ? 1 : undefined
          });
          clock.advanceBy(6_000);
          svc.sweepExpiredLeases(run.id);
        }

        // Finish any remaining
        let rem = svc.claimNextPartition(run.id, 'w-final', 5_000);
        while (rem) {
          await svc.processPartition(rem.id, 'w-final', 'corr-final');
          rem = svc.claimNextPartition(run.id, 'w-final', 5_000);
        }

        expect(svc.getRun(run.id).status).toBe('COMPLETED');
        expect(svc.getRun(run.id).issuedCount).toBe(6);
        expect(svc.checkInvariants().ok).toBe(true);
      }),
      { numRuns: 10 }
    );
  });
});
