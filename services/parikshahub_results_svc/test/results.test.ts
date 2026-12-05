import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { ResultsService } from '../src/service.js';

describe('parikshahub_results_svc (INV-06, INV-07, RES-02..04)', () => {
  it('blocks staging when publication gates fail and publishes exactly at publishAt via VirtualClock', async () => {
    const tBase = 1_765_000_000_000;
    const clock = new VirtualClock(tBase, { frozen: true });
    const svc = new ResultsService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    // Gate failure: pendingReviewCount > 0
    await expect(
      svc.stageRevision(
        {
          examCycleId,
          reason: 'Initial Publication',
          publishAtIso: '2025-12-06T05:47:40.000Z', // tBase + 60s
          gates: {
            finalKeyPublished: true,
            finalKeySetVersion: 2,
            allSheetsScoredAtFinalKey: true,
            pendingReviewCount: 3000,
            unresolvedWithheldCount: 0,
            attendanceClosed: true,
            normRunKeySetVersion: 2,
            rankListBuilt: true
          },
          items: []
        },
        'c1'
      )
    ).rejects.toThrow(/zero_pending_review/);

    // Gates green -> stages hidden
    const rev1 = await svc.stageRevision(
      {
        examCycleId,
        reason: 'Initial Publication',
        publishAtIso: new VirtualClock(tBase + 60_000).nowIso(),
        gates: {
          finalKeyPublished: true,
          finalKeySetVersion: 2,
          allSheetsScoredAtFinalKey: true,
          pendingReviewCount: 0,
          unresolvedWithheldCount: 0,
          attendanceClosed: true,
          normRunKeySetVersion: 2,
          rankListBuilt: true
        },
        items: [
          {
            applicantId: '01950000-0000-7000-8000-000000000101',
            rollNo: 'SSRB26000001',
            dob: '1999-01-01',
            rawMarks: '110.25',
            normalisedMarks: '112.50',
            rank: 1,
            selectedPost: 'POST_0001'
          }
        ]
      },
      'c2'
    );
    expect(rev1.status).toBe('STAGED');

    // T - 1s: scheduler does not publish
    clock.set(tBase + 59_000);
    expect(await svc.tickPublicationScheduler()).toHaveLength(0);
    expect(svc.getReleasePointer(examCycleId)).toBeUndefined();

    // T: scheduler flips single release_pointer and emits published event once
    clock.set(tBase + 60_000);
    expect(await svc.tickPublicationScheduler()).toHaveLength(1);
    expect(await svc.tickPublicationScheduler()).toHaveLength(0); // idempotent
    expect(svc.getReleasePointer(examCycleId)?.revisionId).toBe(rev1.id);
    expect(svc.verifyRevisionHashChain(examCycleId)).toBe(true);
  });
});
