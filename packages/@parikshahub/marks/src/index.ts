import { Decimal } from 'decimal.js';

// High precision intermediate decimal arithmetic (50 significant digits)
const HighDecimal = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_UP });

declare const qmBrand: unique symbol;
export type QuarterMarks = number & { readonly [qmBrand]: 'QuarterMarks' };

export const CORRECT_QM = 4 as QuarterMarks; // +1.00 mark
export const WRONG_QM = -1 as QuarterMarks; // -0.25 mark
export const BLANK_QM = 0 as QuarterMarks; //  0.00 mark

export type AnswerOption = 'A' | 'B' | 'C' | 'D';
export type CandidateAnswer = AnswerOption | 'MULTI' | null;
export type QuestionOutcome = 'CORRECT' | 'WRONG' | 'BLANK' | 'DROPPED_CREDIT';
export type MultiBubblePolicy = 'BLANK' | 'WRONG';

export interface KeyItemSpec {
  questionNo: number;
  status: 'ACTIVE' | 'DROPPED';
  accepted: readonly AnswerOption[];
}

export interface ScoreSheetOptions {
  multiBubblePolicy?: MultiBubblePolicy;
}

export interface ScoredSheetResult {
  rawQuarterMarks: QuarterMarks;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedCreditCount: number;
  outcomes: QuestionOutcome[];
}

export function quarterMarks(value: number): QuarterMarks {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`QuarterMarks must be an integer, got ${String(value)}`);
  }
  return value as QuarterMarks;
}

export function formatQuarterMarks(qm: QuarterMarks): string {
  const d = new HighDecimal(qm).div(4);
  return d.toFixed(2);
}

/**
 * Pure deterministic OMR scoring function (+4 / -1 / 0 quarter-marks).
 * Dropped questions grant +4 quarter-marks (+1 mark) to everyone, including blank/multi.
 */
export function scoreSheet(
  answers: readonly CandidateAnswer[],
  keyItems: readonly KeyItemSpec[],
  options: ScoreSheetOptions = {}
): ScoredSheetResult {
  if (answers.length !== keyItems.length) {
    throw new Error(
      `Answer vector length (${String(answers.length)}) does not match key length (${String(keyItems.length)})`
    );
  }
  const multiBubblePolicy = options.multiBubblePolicy ?? 'BLANK';

  let totalQm = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let blankCount = 0;
  let droppedCreditCount = 0;
  const outcomes: QuestionOutcome[] = new Array<QuestionOutcome>(keyItems.length);

  for (let i = 0; i < keyItems.length; i++) {
    const key = keyItems[i];
    const ans = answers[i];
    if (!key) {
      throw new Error(`Missing key item at index ${String(i)}`);
    }

    if (key.status === 'DROPPED') {
      totalQm += CORRECT_QM;
      droppedCreditCount += 1;
      outcomes[i] = 'DROPPED_CREDIT';
      continue;
    }

    if (key.accepted.length === 0) {
      throw new Error(`Active question ${String(key.questionNo)} must have >= 1 accepted answer`);
    }

    if (ans === null || ans === undefined) {
      blankCount += 1;
      outcomes[i] = 'BLANK';
      continue;
    }

    if (ans === 'MULTI') {
      if (multiBubblePolicy === 'WRONG') {
        totalQm += WRONG_QM;
        wrongCount += 1;
        outcomes[i] = 'WRONG';
      } else {
        blankCount += 1;
        outcomes[i] = 'BLANK';
      }
      continue;
    }

    if (key.accepted.includes(ans)) {
      totalQm += CORRECT_QM;
      correctCount += 1;
      outcomes[i] = 'CORRECT';
    } else {
      totalQm += WRONG_QM;
      wrongCount += 1;
      outcomes[i] = 'WRONG';
    }
  }

  return {
    rawQuarterMarks: quarterMarks(totalQm),
    correctCount,
    wrongCount,
    blankCount,
    droppedCreditCount,
    outcomes
  };
}

export interface ShiftAggregate {
  shiftId: string;
  count: number;
  sumRawQm: bigint;
  sumSqRawQm: bigint;
}

export interface NormalisationPolicy {
  version: string;
  sdType: 'POPULATION' | 'SAMPLE';
  pooling: 'POOLED_ACROSS_SHIFTS';
  roundingMode: 'HALF_UP';
  decimalPlaces: number;
}

export const DEFAULT_NORM_POLICY_V1: NormalisationPolicy = {
  version: 'norm_v1',
  sdType: 'POPULATION',
  pooling: 'POOLED_ACROSS_SHIFTS',
  roundingMode: 'HALF_UP',
  decimalPlaces: 2
};

export interface ShiftStats {
  shiftId: string;
  count: number;
  meanMarks: string;
  sdMarks: string;
  meanDecimal: Decimal;
  sdDecimal: Decimal;
}

export interface OverallStats {
  count: number;
  meanMarks: string;
  sdMarks: string;
  meanDecimal: Decimal;
  sdDecimal: Decimal;
}

export function accumulateShiftAggregate(
  shiftId: string,
  scoresQm: readonly QuarterMarks[]
): ShiftAggregate {
  let sum = 0n;
  let sumSq = 0n;
  for (const qm of scoresQm) {
    const v = BigInt(qm);
    sum += v;
    sumSq += v * v;
  }
  return {
    shiftId,
    count: scoresQm.length,
    sumRawQm: sum,
    sumSqRawQm: sumSq
  };
}

function computeMeanAndSd(
  count: number,
  sumQm: bigint,
  sumSqQm: bigint,
  sdType: 'POPULATION' | 'SAMPLE'
): { mean: Decimal; sd: Decimal } {
  if (count <= 0) {
    throw new Error('Cannot compute stats over empty population');
  }
  const n = new HighDecimal(count);
  // Convert quarter-marks to exact marks by dividing by 4 (or 16 for squared)
  const sumMarks = new HighDecimal(sumQm.toString()).div(4);
  const sumSqMarks = new HighDecimal(sumSqQm.toString()).div(16);

  const mean = sumMarks.div(n);
  if (count === 1) {
    return { mean, sd: new HighDecimal(0) };
  }

  // Exact variance numerator: sumSqMarks - (sumMarks^2 / n)
  const numerator = Decimal.max(new HighDecimal(0), sumSqMarks.minus(sumMarks.pow(2).div(n)));
  const denom = sdType === 'SAMPLE' ? new HighDecimal(count - 1) : n;
  const variance = numerator.div(denom);
  const sd = variance.sqrt();
  return { mean, sd };
}

export function computeShiftStats(
  agg: ShiftAggregate,
  policy: NormalisationPolicy = DEFAULT_NORM_POLICY_V1
): ShiftStats {
  const { mean, sd } = computeMeanAndSd(agg.count, agg.sumRawQm, agg.sumSqRawQm, policy.sdType);
  return {
    shiftId: agg.shiftId,
    count: agg.count,
    meanMarks: mean.toFixed(6),
    sdMarks: sd.toFixed(6),
    meanDecimal: mean,
    sdDecimal: sd
  };
}

export function computeOverallStats(
  aggs: readonly ShiftAggregate[],
  policy: NormalisationPolicy = DEFAULT_NORM_POLICY_V1
): OverallStats {
  let totalCount = 0;
  let totalSum = 0n;
  let totalSumSq = 0n;
  for (const a of aggs) {
    totalCount += a.count;
    totalSum += a.sumRawQm;
    totalSumSq += a.sumSqRawQm;
  }
  const { mean, sd } = computeMeanAndSd(totalCount, totalSum, totalSumSq, policy.sdType);
  return {
    count: totalCount,
    meanMarks: mean.toFixed(6),
    sdMarks: sd.toFixed(6),
    meanDecimal: mean,
    sdDecimal: sd
  };
}

export interface NormalisedScoreResult {
  normalisedMarks: string;
  normalisedHundredths: number;
}

/**
 * Normalised = (raw - shiftMean) / shiftSD * overallSD + overallMean
 * Zero-variance shift guard: when shiftSD == 0, maps to overallMean (preserving exact shift mean).
 * Rounds HALF_UP to policy.decimalPlaces (default 2) only at the end.
 */
export function normaliseScore(
  rawQm: QuarterMarks,
  shiftStats: ShiftStats,
  overallStats: OverallStats,
  policy: NormalisationPolicy = DEFAULT_NORM_POLICY_V1
): NormalisedScoreResult {
  const rawMarks = new HighDecimal(rawQm).div(4);
  let normalised: Decimal;

  if (shiftStats.sdDecimal.isZero()) {
    normalised = overallStats.meanDecimal;
  } else {
    normalised = rawMarks
      .minus(shiftStats.meanDecimal)
      .div(shiftStats.sdDecimal)
      .mul(overallStats.sdDecimal)
      .plus(overallStats.meanDecimal);
  }

  const rounded = normalised.toDecimalPlaces(policy.decimalPlaces, HighDecimal.ROUND_HALF_UP);
  const scale = 10 ** policy.decimalPlaces;
  const hundredths = rounded.mul(scale).toNumber();

  return {
    normalisedMarks: rounded.toFixed(policy.decimalPlaces),
    normalisedHundredths: hundredths
  };
}
