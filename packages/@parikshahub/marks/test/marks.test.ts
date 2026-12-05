import { describe, it, expect } from 'vitest';
import {
  DEFAULT_NORM_POLICY_V1,
  accumulateShiftAggregate,
  computeOverallStats,
  computeShiftStats,
  normaliseScore,
  quarterMarks,
  scoreSheet,
  type CandidateAnswer,
  type KeyItemSpec
} from '../src/index.js';

describe('@parikshahub/marks', () => {
  it('scores +4/-1/0 quarter-marks, multi-accept, and dropped=+4 for all including blank', () => {
    const key: KeyItemSpec[] = [
      { questionNo: 1, status: 'ACTIVE', accepted: ['A'] },
      { questionNo: 2, status: 'ACTIVE', accepted: ['B', 'C'] },
      { questionNo: 3, status: 'ACTIVE', accepted: ['D'] },
      { questionNo: 4, status: 'ACTIVE', accepted: ['A'] },
      { questionNo: 5, status: 'DROPPED', accepted: [] },
      { questionNo: 6, status: 'ACTIVE', accepted: ['B'] }
    ];
    const answers: CandidateAnswer[] = ['A', 'C', 'A', null, null, 'MULTI'];
    const result = scoreSheet(answers, key);
    // Q1:+4, Q2:+4, Q3:-1, Q4:0, Q5(dropped+blank):+4, Q6(multi=blank):0 => 11 qm = 2.75 marks
    expect(result.rawQuarterMarks).toBe(11);
    expect(result.correctCount).toBe(2);
    expect(result.wrongCount).toBe(1);
    expect(result.blankCount).toBe(2);
    expect(result.droppedCreditCount).toBe(1);
  });

  it('normalises deterministically with exact integer sums and zero-variance guard', () => {
    const s1 = accumulateShiftAggregate('shift-1', [
      quarterMarks(40), // 10
      quarterMarks(80), // 20
      quarterMarks(120) // 30
    ]);
    const s2 = accumulateShiftAggregate('shift-2', [
      quarterMarks(100), // 25
      quarterMarks(100) // 25 (zero SD!)
    ]);

    const s1Stats = computeShiftStats(s1, DEFAULT_NORM_POLICY_V1);
    const s2Stats = computeShiftStats(s2, DEFAULT_NORM_POLICY_V1);
    const overall = computeOverallStats([s1, s2], DEFAULT_NORM_POLICY_V1);

    expect(s1Stats.meanMarks).toBe('20.000000');
    expect(s2Stats.sdDecimal.isZero()).toBe(true);

    // Zero-variance shift maps to overall mean = (10+20+30+25+25)/5 = 22.00
    const s2Norm = normaliseScore(quarterMarks(100), s2Stats, overall);
    expect(s2Norm.normalisedMarks).toBe('22.00');
    expect(s2Norm.normalisedHundredths).toBe(2200);

    // Shift 1 middle candidate (20) has z=0 -> overallMean = 22.00
    const s1Mid = normaliseScore(quarterMarks(80), s1Stats, overall);
    expect(s1Mid.normalisedMarks).toBe('22.00');
  });

  it('rounds half-up at 2 decimal places', () => {
    const s1 = accumulateShiftAggregate('s1', [quarterMarks(0), quarterMarks(40)]); // mean 5, sd 5
    const s2 = accumulateShiftAggregate('s2', [quarterMarks(1), quarterMarks(41)]); // mean 5.25, sd 5
    const s1Stats = computeShiftStats(s1);
    const overall = computeOverallStats([s1, s2]);
    const res = normaliseScore(quarterMarks(20), s1Stats, overall); // raw 5 -> z=0 -> overall mean = 5.125 -> 5.13
    expect(res.normalisedMarks).toBe('5.13');
    expect(res.normalisedHundredths).toBe(513);
  });
});
