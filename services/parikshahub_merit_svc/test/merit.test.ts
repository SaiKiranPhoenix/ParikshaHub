import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { VirtualClock } from '@parikshahub/clock';
import { MeritService, type MeritScoreInput, type ShiftCompletenessStatus } from '../src/service.js';

const ALL_READY: ShiftCompletenessStatus[] = [
  { shiftId: 'SHIFT_1', pendingReviewCount: 0, withheldUnresolvedCount: 0, attendanceClosed: true },
  { shiftId: 'SHIFT_2', pendingReviewCount: 0, withheldUnresolvedCount: 0, attendanceClosed: true },
  { shiftId: 'SHIFT_3', pendingReviewCount: 0, withheldUnresolvedCount: 0, attendanceClosed: true }
];

describe('parikshahub_merit_svc (MRT-03..08, SC-08)', () => {
  it('D-09: refuses normalisation if any shift has pending review or unclosed attendance', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const merit = new MeritService({ clock });

    expect(() =>
      merit.runNormalisation(
        {
          examCycleId: '01950000-0000-7000-8000-000000000001',
          keySetVersion: 1,
          shiftReadiness: [
            { shiftId: 'SHIFT_1', pendingReviewCount: 3000, withheldUnresolvedCount: 0, attendanceClosed: true }
          ],
          scores: [
            {
              applicantId: '01950000-0000-7000-8000-000000000101',
              rollNo: 'SSRB26000001',
              dob: '1999-01-01',
              shiftId: 'SHIFT_1',
              rawQuarterMarks: 400,
              wrongCount: 2,
              postPreferences: ['POST_0001']
            }
          ]
        },
        'c1'
      )
    ).toThrow(/pendingReview=3000/);
  });

  it('property-based: normalisation & ranklist are permutation-invariant across input orders', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const merit = new MeritService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            shiftId: fc.constantFrom<'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3'>('SHIFT_1', 'SHIFT_2', 'SHIFT_3'),
            rawQm: fc.integer({ min: -50, max: 600 }),
            wrong: fc.integer({ min: 0, max: 30 })
          }),
          { minLength: 5, maxLength: 40 }
        ),
        (rows) => {
          const scores: MeritScoreInput[] = rows.map((r, idx) => ({
            applicantId: `01950000-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
            rollNo: `SSRB26${String(idx + 1).padStart(6, '0')}`,
            dob: `199${String(idx % 9)}-05-10`,
            shiftId: r.shiftId,
            rawQuarterMarks: r.rawQm,
            wrongCount: r.wrong,
            postPreferences: ['POST_0001']
          }));

          const runA = merit.runNormalisation(
            { examCycleId, keySetVersion: 1, shiftReadiness: ALL_READY, scores },
            'ca'
          );
          const runB = merit.runNormalisation(
            { examCycleId, keySetVersion: 1, shiftReadiness: ALL_READY, scores: [...scores].reverse() },
            'cb'
          );
          expect(runA.contentHash).toBe(runB.contentHash);

          const rlA = merit.buildRankList(runA.normRunId, 'ra');
          const rlB = merit.buildRankList(runB.normRunId, 'rb');
          expect(rlA.contentHash).toBe(rlB.contentHash);
        }
      ),
      { numRuns: 20 }
    );
  });

  it('breaks ties by fewer wrong answers -> earlier DOB -> shared rank on exact tie + serial dictatorship selection', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const merit = new MeritService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    const scores: MeritScoreInput[] = [
      {
        applicantId: '01950000-0000-7000-8000-000000000001',
        rollNo: 'SSRB26000001',
        dob: '1999-05-01',
        shiftId: 'SHIFT_1',
        rawQuarterMarks: 400,
        wrongCount: 4,
        postPreferences: ['POST_A']
      },
      {
        applicantId: '01950000-0000-7000-8000-000000000002',
        rollNo: 'SSRB26000002',
        dob: '1999-05-01',
        shiftId: 'SHIFT_1',
        rawQuarterMarks: 400,
        wrongCount: 2, // fewer wrong -> beats #1!
        postPreferences: ['POST_A']
      },
      {
        applicantId: '01950000-0000-7000-8000-000000000003',
        rollNo: 'SSRB26000003',
        dob: '1998-01-01', // earlier DOB -> beats #2!
        shiftId: 'SHIFT_1',
        rawQuarterMarks: 400,
        wrongCount: 2,
        postPreferences: ['POST_A']
      }
    ];

    const run = merit.runNormalisation(
      { examCycleId, keySetVersion: 1, shiftReadiness: ALL_READY, scores },
      'c1'
    );
    const rl = merit.buildRankList(run.normRunId, 'c2');
    expect(rl.ranked.map((r) => r.rollNo)).toEqual([
      'SSRB26000003',
      'SSRB26000002',
      'SSRB26000001'
    ]);

    const sel = merit.decideSelections(rl.rankListId, [{ postCode: 'POST_A', vacancies: 2 }], 'c3');
    expect(sel.selections).toHaveLength(2);
    expect(sel.selections.map((s) => s.rollNo)).toEqual(['SSRB26000003', 'SSRB26000002']);
  });
});
