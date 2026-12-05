import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { findJwkByKid, jwkToPublicKeyPem, verifyEd25519 } from '@parikshahub/crypto';
import { AdmitCardService, type CandidateCardInput } from '../src/service.js';

describe('parikshahub_admitcard_svc (SC-04, ADM-04/05/07/08)', () => {
  it('renders PDF + Ed25519 QR token and completes run cleanly when a worker crashes mid-partition (SC-04)', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const svc = new AdmitCardService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    const candidates: CandidateCardInput[] = Array.from({ length: 12 }, (_, i) => ({
      examCycleId,
      applicantId: `01950000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
      rollNo: `SSRB26${String(i + 1).padStart(7, '0')}1`,
      fullName: `Candidate ${String(i + 1)}`,
      centreCode: 'D01-C01',
      centreName: 'Saptagiri Govt College',
      shiftId: 'SHIFT_1',
      seatNo: `S-${String(i + 1)}`,
      assignmentVersion: 1,
      photoVersion: 1,
      detailsVersion: 1,
      templateVersion: 1
    }));

    const { run, partitions } = svc.startBulkRun(examCycleId, candidates, 4);
    expect(partitions).toHaveLength(3);

    // Worker 1 completes partition 0
    const p0 = svc.claimNextPartition(run.id, 'worker-1', 30_000);
    expect(p0).not.toBeNull();
    if (p0) {
      await svc.processPartition(p0.id, 'worker-1', 'corr-1');
    }

    // Worker 1 claims partition 1 and crashes after 2 items!
    const p1 = svc.claimNextPartition(run.id, 'worker-1', 30_000);
    expect(p1).not.toBeNull();
    if (p1) {
      const partial = await svc.processPartition(p1.id, 'worker-1', 'corr-1', {
        crashAfterItems: 2
      });
      expect(partial.completed).toBe(false);
    }

    // Advance virtual clock past lease expiry -> sweeper re-queues partition 1
    clock.advanceBy(31_000);
    const requeued = svc.sweepExpiredLeases(run.id);
    expect(requeued).toBe(1);

    // Worker 2 finishes remaining partitions (1 & 2) idempotently without duplicates
    let next = svc.claimNextPartition(run.id, 'worker-2', 30_000);
    while (next) {
      await svc.processPartition(next.id, 'worker-2', 'corr-2');
      next = svc.claimNextPartition(run.id, 'worker-2', 'corr-2');
    }

    const finalRun = svc.getRun(run.id);
    expect(finalRun.status).toBe('COMPLETED');
    expect(finalRun.issuedCount).toBe(12);
    expect(svc.checkInvariants().ok).toBe(true);

    // Verify PDF bytes and Ed25519 QR signature for candidate 1
    const card = svc.getIssuedCardForCandidate(candidates[0]!.applicantId, examCycleId);
    expect(card).toBeDefined();
    if (card) {
      const pdf = svc.getStoredPdf(card.objectKey);
      expect(pdf?.subarray(0, 4).toString()).toBe('%PDF');

      const [payloadB64, sigB64] = card.qrToken.split('.');
      const jwks = svc.getJwks();
      const jwk = findJwkByKid(jwks, 'admit-kid-1');
      expect(jwk).toBeDefined();
      if (jwk && payloadB64 && sigB64) {
        expect(verifyEd25519(payloadB64, sigB64, jwkToPublicKeyPem(jwk))).toBe(true);
      }
    }
  });

  it('supersedes old card before issuing new version on photo update', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const svc = new AdmitCardService({ clock });
    const base: CandidateCardInput = {
      examCycleId: '01950000-0000-7000-8000-000000000001',
      applicantId: '01950000-0000-7000-8000-000000000099',
      rollNo: 'SSRB2600000991',
      fullName: 'Test Candidate',
      centreCode: 'D01-C01',
      centreName: 'College',
      shiftId: 'SHIFT_1',
      seatNo: 'S-1',
      assignmentVersion: 1,
      photoVersion: 1,
      detailsVersion: 1,
      templateVersion: 1
    };

    const c1 = await svc.issueSingleCard(base, 'corr-a');
    const c2 = await svc.issueSingleCard({ ...base, photoVersion: 2 }, 'corr-b');

    expect(c1.status).toBe('SUPERSEDED');
    expect(c2.status).toBe('ISSUED');
    expect(c2.version).toBe(2);
    expect(svc.getEmittedEvents().some((e) => e.type === 'admitcard.card.invalidated.v1')).toBe(true);
  });
});
