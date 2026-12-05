import { createHash } from 'node:crypto';
import type { Clock } from '@parikshahub/clock';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import {
  DEFAULT_NORM_POLICY_V1,
  accumulateShiftAggregate,
  computeOverallStats,
  computeShiftStats,
  normaliseScore,
  quarterMarks,
  type NormalisationPolicy,
  type OverallStats,
  type QuarterMarks,
  type ShiftStats
} from '@parikshahub/marks';

export type ShiftId = 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';

export interface MeritScoreInput {
  applicantId: string;
  rollNo: string;
  dob: string;
  shiftId: ShiftId;
  rawQuarterMarks: number;
  wrongCount: number;
  postPreferences: string[];
}

export interface ShiftCompletenessStatus {
  shiftId: ShiftId;
  pendingReviewCount: number;
  withheldUnresolvedCount: number;
  attendanceClosed: boolean;
}

export interface NormalisedCandidateEntry {
  applicantId: string;
  rollNo: string;
  dob: string;
  shiftId: ShiftId;
  rawQuarterMarks: number;
  normalisedMarks: string;
  normalisedHundredths: number;
  wrongCount: number;
  postPreferences: string[];
}

export interface RankedCandidateEntry extends NormalisedCandidateEntry {
  rank: number;
}

export interface NormRunRecord {
  normRunId: string;
  examCycleId: string;
  keySetVersion: number;
  policyVersion: string;
  contentHash: string;
  shiftStats: ShiftStats[];
  overallStats: OverallStats;
  entries: NormalisedCandidateEntry[];
  createdAt: string;
}

export interface RankListRecord {
  rankListId: string;
  normRunId: string;
  examCycleId: string;
  contentHash: string;
  ranked: RankedCandidateEntry[];
  builtAt: string;
}

export interface PostVacancy {
  postCode: string;
  vacancies: number;
}

export interface SelectionEntry {
  applicantId: string;
  rollNo: string;
  postCode: string;
  rank: number;
  cutoffTieResolved: boolean;
}

export class MeritService {
  private readonly policies = new Map<string, NormalisationPolicy>([
    [DEFAULT_NORM_POLICY_V1.version, DEFAULT_NORM_POLICY_V1]
  ]);
  private readonly normRuns = new Map<string, NormRunRecord>();
  private readonly rankLists = new Map<string, RankListRecord>();
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(private readonly options: { clock: Clock }) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  registerPolicy(policy: NormalisationPolicy): void {
    this.policies.set(policy.version, policy);
  }

  getNormRun(normRunId: string): NormRunRecord {
    const r = this.normRuns.get(normRunId);
    if (!r) throw new HttpProblemError({ status: 404, title: 'Norm Run Not Found' });
    return r;
  }

  getRankList(rankListId: string): RankListRecord {
    const r = this.rankLists.get(rankListId);
    if (!r) throw new HttpProblemError({ status: 404, title: 'Rank List Not Found' });
    return r;
  }

  /**
   * D-09 / MRT-03: Refuses normalisation unless every shift has 0 pending review,
   * 0 unresolved withheld sheets, and attendance is closed.
   */
  runNormalisation(
    params: {
      examCycleId: string;
      keySetVersion: number;
      policyVersion?: string;
      scores: readonly MeritScoreInput[];
      shiftReadiness: readonly ShiftCompletenessStatus[];
    },
    correlationId: string
  ): NormRunRecord {
    const policyVer = params.policyVersion ?? DEFAULT_NORM_POLICY_V1.version;
    const policy = this.policies.get(policyVer);
    if (!policy) {
      throw new HttpProblemError({ status: 404, title: 'Normalisation Policy Not Found' });
    }

    for (const sr of params.shiftReadiness) {
      if (sr.pendingReviewCount > 0 || sr.withheldUnresolvedCount > 0 || !sr.attendanceClosed) {
        throw new HttpProblemError({
          status: 409,
          title: 'Normalisation Preconditions Not Met',
          detail: `Shift ${sr.shiftId} not terminal (pendingReview=${String(sr.pendingReviewCount)}, withheld=${String(sr.withheldUnresolvedCount)}, attendanceClosed=${String(sr.attendanceClosed)})`
        });
      }
    }

    if (params.scores.length === 0) {
      throw new HttpProblemError({ status: 400, title: 'No Scores To Normalise' });
    }

    // Group scores deterministically by shift
    const byShift = new Map<ShiftId, QuarterMarks[]>();
    for (const s of params.scores) {
      const list = byShift.get(s.shiftId) ?? [];
      list.push(quarterMarks(s.rawQuarterMarks));
      byShift.set(s.shiftId, list);
    }

    const aggs = Array.from(byShift.entries())
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([shiftId, qms]) => accumulateShiftAggregate(shiftId, qms));

    const shiftStatsList = aggs.map((agg) => computeShiftStats(agg, policy));
    const shiftStatsById = new Map(shiftStatsList.map((st) => [st.shiftId, st]));
    const overallStats = computeOverallStats(aggs, policy);

    const sortedInputs = [...params.scores].sort((a, b) =>
      a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0
    );

    const entries: NormalisedCandidateEntry[] = sortedInputs.map((s) => {
      const st = shiftStatsById.get(s.shiftId);
      if (!st) {
        throw new Error(`Missing shift stats for ${s.shiftId}`);
      }
      const norm = normaliseScore(quarterMarks(s.rawQuarterMarks), st, overallStats, policy);
      return {
        applicantId: s.applicantId,
        rollNo: s.rollNo,
        dob: s.dob,
        shiftId: s.shiftId,
        rawQuarterMarks: s.rawQuarterMarks,
        normalisedMarks: norm.normalisedMarks,
        normalisedHundredths: norm.normalisedHundredths,
        wrongCount: s.wrongCount,
        postPreferences: s.postPreferences
      };
    });

    const hash = createHash('sha256');
    hash.update(`${params.examCycleId}:${String(params.keySetVersion)}:${policy.version}`);
    for (const e of entries) {
      hash.update(`|${e.applicantId}:${e.normalisedMarks}`);
    }
    const contentHash = hash.digest('hex');

    const normRunId = newUuidV7(this.options.clock.nowMs());
    const createdAt = this.options.clock.nowIso();
    const record: NormRunRecord = {
      normRunId,
      examCycleId: params.examCycleId,
      keySetVersion: params.keySetVersion,
      policyVersion: policy.version,
      contentHash,
      shiftStats: shiftStatsList,
      overallStats,
      entries,
      createdAt
    };
    this.normRuns.set(normRunId, record);

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'merit.normalisation.completed.v1',
        producer: 'parikshahub_merit_svc',
        aggregateId: normRunId,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          normRunId,
          examCycleId: params.examCycleId,
          keySetVersion: params.keySetVersion,
          policyVersion: policy.version,
          contentHash,
          overallMeanMarks: overallStats.meanMarks,
          overallSdMarks: overallStats.sdMarks,
          candidateCount: entries.length,
          completedAt: createdAt
        }
      })
    );

    return record;
  }

  /**
   * MRT-08 / D-23: Normalised desc -> fewer wrong answers -> earlier DOB -> shared rank on exact ties;
   * deterministic display order by rollNo.
   */
  buildRankList(normRunId: string, correlationId: string): RankListRecord {
    const run = this.getNormRun(normRunId);
    const sorted = [...run.entries].sort((a, b) => {
      if (a.normalisedHundredths !== b.normalisedHundredths) {
        return b.normalisedHundredths - a.normalisedHundredths;
      }
      if (a.wrongCount !== b.wrongCount) {
        return a.wrongCount - b.wrongCount;
      }
      if (a.dob !== b.dob) {
        return a.dob < b.dob ? -1 : 1; // earlier DOB first
      }
      return a.rollNo < b.rollNo ? -1 : a.rollNo > b.rollNo ? 1 : 0;
    });

    const ranked: RankedCandidateEntry[] = [];
    let currentRank = 0;
    for (let i = 0; i < sorted.length; i++) {
      const cur = sorted[i];
      if (!cur) continue;
      const prev = i > 0 ? sorted[i - 1] : undefined;
      const isExactTie =
        prev !== undefined &&
        prev.normalisedHundredths === cur.normalisedHundredths &&
        prev.wrongCount === cur.wrongCount &&
        prev.dob === cur.dob;

      if (!isExactTie) {
        currentRank = i + 1;
      }
      ranked.push({ ...cur, rank: currentRank });
    }

    const hash = createHash('sha256');
    for (const r of ranked) {
      hash.update(`|${String(r.rank)}:${r.applicantId}:${r.normalisedMarks}`);
    }
    const contentHash = hash.digest('hex');

    const rankListId = newUuidV7(this.options.clock.nowMs());
    const builtAt = this.options.clock.nowIso();
    const record: RankListRecord = {
      rankListId,
      normRunId: run.normRunId,
      examCycleId: run.examCycleId,
      contentHash,
      ranked,
      builtAt
    };
    this.rankLists.set(rankListId, record);

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'merit.ranklist.built.v1',
        producer: 'parikshahub_merit_svc',
        aggregateId: rankListId,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          rankListId,
          normRunId: run.normRunId,
          examCycleId: run.examCycleId,
          contentHash,
          candidateCount: ranked.length,
          builtAt
        }
      })
    );

    return record;
  }

  /**
   * D-22 / D-23: Serial dictatorship over post preferences against vacancies;
   * ties at cutoff resolved deterministically by rollNo and flagged.
   */
  decideSelections(
    rankListId: string,
    vacancies: readonly PostVacancy[],
    correlationId: string
  ): { selectionRunId: string; selections: SelectionEntry[]; contentHash: string } {
    const rl = this.getRankList(rankListId);
    const remaining = new Map(vacancies.map((v) => [v.postCode, v.vacancies]));
    const selections: SelectionEntry[] = [];

    for (let i = 0; i < rl.ranked.length; i++) {
      const cand = rl.ranked[i];
      if (!cand) continue;
      const hasTieNeighbor =
        (i > 0 && rl.ranked[i - 1]?.rank === cand.rank) ||
        (i + 1 < rl.ranked.length && rl.ranked[i + 1]?.rank === cand.rank);

      for (const postCode of cand.postPreferences) {
        const rem = remaining.get(postCode) ?? 0;
        if (rem > 0) {
          remaining.set(postCode, rem - 1);
          selections.push({
            applicantId: cand.applicantId,
            rollNo: cand.rollNo,
            postCode,
            rank: cand.rank,
            cutoffTieResolved: hasTieNeighbor && rem === 1
          });
          break;
        }
      }
    }

    const hash = createHash('sha256');
    for (const s of selections) {
      hash.update(`|${s.applicantId}:${s.postCode}:${String(s.rank)}`);
    }
    const contentHash = hash.digest('hex');
    const selectionRunId = newUuidV7(this.options.clock.nowMs());

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'merit.selection.decided.v1',
        producer: 'parikshahub_merit_svc',
        aggregateId: selectionRunId,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          selectionRunId,
          rankListId: rl.rankListId,
          examCycleId: rl.examCycleId,
          selectedCount: selections.length,
          contentHash,
          decidedAt: this.options.clock.nowIso()
        }
      })
    );

    return { selectionRunId, selections, contentHash };
  }
}
