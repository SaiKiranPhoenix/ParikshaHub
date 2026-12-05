import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import {
  scoreSheet,
  type CandidateAnswer,
  type KeyItemSpec,
  type QuestionOutcome
} from '@parikshahub/marks';

export type ShiftId = 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
export const SCORING_VERSION = 'score_v1';

export interface ReplicatedKeySet {
  keySetId: string;
  examCycleId: string;
  version: number;
  kind: 'PROVISIONAL' | 'REVISED' | 'FINAL';
  contentHash: string;
  papers: Array<{ shiftId: ShiftId; items: KeyItemSpec[] }>;
}

export interface SheetAnswersRecord {
  sheetId: string;
  examCycleId: string;
  applicantId: string;
  rollNo: string;
  shiftId: ShiftId;
  objectKey: string;
  sheetSha256: string;
  answersVersion: number;
  answers: CandidateAnswer[];
  withheldReason: 'ABSENT_CANDIDATE' | 'SERIAL_CONFLICT' | null;
}

export interface ScoreRecord {
  id: string;
  sheetId: string;
  examCycleId: string;
  applicantId: string;
  rollNo: string;
  shiftId: ShiftId;
  keySetId: string;
  keySetVersion: number;
  keySetHash: string;
  answersVersion: number;
  scoringVersion: string;
  sheetSha256: string;
  objectKey: string;
  inputHash: string;
  rawQuarterMarks: number;
  correctCount: number;
  wrongCount: number;
  blankCount: number;
  droppedCreditCount: number;
  outcomes: QuestionOutcome[];
  scoredAt: string;
}

export interface QuestionScoreDiff {
  questionNo: number;
  oldOutcome: QuestionOutcome;
  newOutcome: QuestionOutcome;
}

export interface SheetRescoreDiff {
  sheetId: string;
  applicantId: string;
  fromKeyVersion: number;
  toKeyVersion: number;
  oldQuarterMarks: number;
  newQuarterMarks: number;
  deltaQuarterMarks: number;
  questionChanges: QuestionScoreDiff[];
}

export interface RescoreRun {
  id: string;
  examCycleId: string;
  keySetVersion: number;
  status: 'RUNNING' | 'COMPLETED';
  totalSheets: number;
  changedSheetsCount: number;
  createdAt: string;
  completedAt: string | null;
}

export interface RescoreChunk {
  id: string;
  runId: string;
  chunkIndex: number;
  sheetIds: string[];
  status: 'PENDING' | 'LEASED' | 'DONE';
  leaseOwner: string | null;
  leaseExpiresAtMs: number | null;
}

export class ScoringService {
  private readonly keySets = new Map<string, ReplicatedKeySet>(); // `${examCycleId}:${version}`
  private readonly sheets = new Map<string, SheetAnswersRecord>();
  private readonly scoresByTuple = new Map<string, ScoreRecord>(); // `${sheetId}:${keySetVersion}:${answersVersion}`
  private readonly diffsByApplicant = new Map<string, SheetRescoreDiff[]>();
  private readonly rescoreRuns = new Map<string, RescoreRun>();
  private readonly rescoreChunks = new Map<string, RescoreChunk>();
  private readonly seenEvents = new Set<string>();
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(private readonly options: { clock: Clock }) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getRescoreRun(runId: string): RescoreRun {
    const r = this.rescoreRuns.get(runId);
    if (!r) throw new HttpProblemError({ status: 404, title: 'Rescore Run Not Found' });
    return r;
  }

  upsertReplicatedKeySet(ks: ReplicatedKeySet): void {
    this.keySets.set(`${ks.examCycleId}:${String(ks.version)}`, ks);
  }

  getLatestKeySet(examCycleId: string): ReplicatedKeySet | undefined {
    let best: ReplicatedKeySet | undefined;
    for (const ks of this.keySets.values()) {
      if (ks.examCycleId === examCycleId && (!best || ks.version > best.version)) {
        best = ks;
      }
    }
    return best;
  }

  ingestSheetAnswers(
    params: {
      eventId: string;
      sheetId: string;
      examCycleId: string;
      applicantId: string;
      rollNo: string;
      shiftId: ShiftId;
      objectKey: string;
      sheetSha256: string;
      answersVersion: number;
      answers: CandidateAnswer[];
    },
    correlationId: string
  ): ScoreRecord | null {
    if (this.seenEvents.has(params.eventId)) return null;
    this.seenEvents.add(params.eventId);

    const existingSheet = this.sheets.get(params.sheetId);
    if (!existingSheet || params.answersVersion > existingSheet.answersVersion) {
      this.sheets.set(params.sheetId, {
        sheetId: params.sheetId,
        examCycleId: params.examCycleId,
        applicantId: params.applicantId,
        rollNo: params.rollNo,
        shiftId: params.shiftId,
        objectKey: params.objectKey,
        sheetSha256: params.sheetSha256,
        answersVersion: params.answersVersion,
        answers: params.answers,
        withheldReason: existingSheet?.withheldReason ?? null
      });
    }

    const latestKey = this.getLatestKeySet(params.examCycleId);
    if (!latestKey) return null;
    return this.scoreOneSheet(params.sheetId, latestKey.version, correlationId);
  }

  scoreOneSheet(
    sheetId: string,
    keySetVersion: number,
    correlationId: string
  ): ScoreRecord | null {
    const sheet = this.sheets.get(sheetId);
    if (!sheet) throw new HttpProblemError({ status: 404, title: 'Sheet Not Found' });

    if (sheet.withheldReason) {
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'scoring.sheet.withheld.v1',
          producer: 'parikshahub_scoring_svc',
          aggregateId: sheet.sheetId,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            sheetId: sheet.sheetId,
            examCycleId: sheet.examCycleId,
            applicantId: sheet.applicantId,
            shiftId: sheet.shiftId,
            reason: sheet.withheldReason,
            withheldAt: this.options.clock.nowIso()
          }
        })
      );
      return null;
    }

    const tupleKey = `${sheet.sheetId}:${String(keySetVersion)}:${String(sheet.answersVersion)}`;
    const existing = this.scoresByTuple.get(tupleKey);
    if (existing) return existing;

    const ks = this.keySets.get(`${sheet.examCycleId}:${String(keySetVersion)}`);
    if (!ks) {
      throw new HttpProblemError({
        status: 404,
        title: 'KeySet Version Missing',
        detail: `KeySet v${String(keySetVersion)} not yet replicated`
      });
    }

    const paper = ks.papers.find((p) => p.shiftId === sheet.shiftId);
    if (!paper) throw new HttpProblemError({ status: 404, title: 'Shift Paper Missing In KeySet' });

    const computed = scoreSheet(sheet.answers, paper.items);
    const scoredAt = this.options.clock.nowIso();
    const record: ScoreRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      sheetId: sheet.sheetId,
      examCycleId: sheet.examCycleId,
      applicantId: sheet.applicantId,
      rollNo: sheet.rollNo,
      shiftId: sheet.shiftId,
      keySetId: ks.keySetId,
      keySetVersion: ks.version,
      keySetHash: ks.contentHash,
      answersVersion: sheet.answersVersion,
      scoringVersion: SCORING_VERSION,
      sheetSha256: sheet.sheetSha256,
      objectKey: sheet.objectKey,
      inputHash: sha256Hex(`${sheet.sheetSha256}:${ks.contentHash}:${String(sheet.answersVersion)}`),
      rawQuarterMarks: computed.rawQuarterMarks,
      correctCount: computed.correctCount,
      wrongCount: computed.wrongCount,
      blankCount: computed.blankCount,
      droppedCreditCount: computed.droppedCreditCount,
      outcomes: computed.outcomes,
      scoredAt
    };

    this.scoresByTuple.set(tupleKey, record);

    // Record per-question diff if a previous keySetVersion score exists for this sheet
    let prevScore: ScoreRecord | undefined;
    for (const s of this.scoresByTuple.values()) {
      if (
        s.sheetId === sheet.sheetId &&
        s.keySetVersion < keySetVersion &&
        (!prevScore || s.keySetVersion > prevScore.keySetVersion)
      ) {
        prevScore = s;
      }
    }
    if (prevScore) {
      const qChanges: QuestionScoreDiff[] = [];
      for (let i = 0; i < record.outcomes.length; i++) {
        const oldOut = prevScore.outcomes[i];
        const newOut = record.outcomes[i];
        if (oldOut && newOut && oldOut !== newOut) {
          qChanges.push({ questionNo: i + 1, oldOutcome: oldOut, newOutcome: newOut });
        }
      }
      if (qChanges.length > 0 || prevScore.rawQuarterMarks !== record.rawQuarterMarks) {
        const list = this.diffsByApplicant.get(sheet.applicantId) ?? [];
        list.push({
          sheetId: sheet.sheetId,
          applicantId: sheet.applicantId,
          fromKeyVersion: prevScore.keySetVersion,
          toKeyVersion: record.keySetVersion,
          oldQuarterMarks: prevScore.rawQuarterMarks,
          newQuarterMarks: record.rawQuarterMarks,
          deltaQuarterMarks: record.rawQuarterMarks - prevScore.rawQuarterMarks,
          questionChanges: qChanges
        });
        this.diffsByApplicant.set(sheet.applicantId, list);
      }
    }

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'scoring.sheet.scored.v1',
        producer: 'parikshahub_scoring_svc',
        aggregateId: record.sheetId,
        aggregateVersion: keySetVersion,
        correlationId,
        clock: this.options.clock,
        payload: {
          scoreId: record.id,
          sheetId: record.sheetId,
          examCycleId: record.examCycleId,
          applicantId: record.applicantId,
          rollNo: record.rollNo,
          shiftId: record.shiftId,
          keySetId: record.keySetId,
          keySetVersion: record.keySetVersion,
          keySetHash: record.keySetHash,
          answersVersion: record.answersVersion,
          scoringVersion: record.scoringVersion,
          sheetSha256: record.sheetSha256,
          objectKey: record.objectKey,
          rawQuarterMarks: record.rawQuarterMarks,
          correctCount: record.correctCount,
          wrongCount: record.wrongCount,
          blankCount: record.blankCount,
          droppedCreditCount: record.droppedCreditCount,
          scoredAt: record.scoredAt
        }
      })
    );

    return record;
  }

  startRescoreRun(
    examCycleId: string,
    keySetVersion: number,
    chunkSize = 500
  ): { run: RescoreRun; chunks: RescoreChunk[] } {
    const cycleSheets = Array.from(this.sheets.values())
      .filter((s) => s.examCycleId === examCycleId && !s.withheldReason)
      .map((s) => s.sheetId)
      .sort();

    const runId = newUuidV7(this.options.clock.nowMs());
    const run: RescoreRun = {
      id: runId,
      examCycleId,
      keySetVersion,
      status: 'RUNNING',
      totalSheets: cycleSheets.length,
      changedSheetsCount: 0,
      createdAt: this.options.clock.nowIso(),
      completedAt: null
    };
    this.rescoreRuns.set(runId, run);

    const chunks: RescoreChunk[] = [];
    for (let i = 0, idx = 0; i < cycleSheets.length; i += chunkSize, idx += 1) {
      const chunk: RescoreChunk = {
        id: newUuidV7(this.options.clock.nowMs()),
        runId,
        chunkIndex: idx,
        sheetIds: cycleSheets.slice(i, i + chunkSize),
        status: 'PENDING',
        leaseOwner: null,
        leaseExpiresAtMs: null
      };
      this.rescoreChunks.set(chunk.id, chunk);
      chunks.push(chunk);
    }

    return { run, chunks };
  }

  claimNextRescoreChunk(runId: string, workerId: string, leaseMs = 30_000): RescoreChunk | null {
    const nowMs = this.options.clock.nowMs();
    for (const c of this.rescoreChunks.values()) {
      if (c.runId === runId && c.status === 'PENDING') {
        c.status = 'LEASED';
        c.leaseOwner = workerId;
        c.leaseExpiresAtMs = nowMs + leaseMs;
        return c;
      }
    }
    return null;
  }

  sweepExpiredRescoreLeases(runId: string): number {
    const nowMs = this.options.clock.nowMs();
    let count = 0;
    for (const c of this.rescoreChunks.values()) {
      if (
        c.runId === runId &&
        c.status === 'LEASED' &&
        c.leaseExpiresAtMs !== null &&
        nowMs >= c.leaseExpiresAtMs
      ) {
        c.status = 'PENDING';
        c.leaseOwner = null;
        c.leaseExpiresAtMs = null;
        count += 1;
      }
    }
    return count;
  }

  processRescoreChunk(
    chunkId: string,
    workerId: string,
    correlationId: string,
    options: { crashAfterItems?: number } = {}
  ): { completed: boolean; processed: number } {
    const chunk = this.rescoreChunks.get(chunkId);
    if (!chunk) throw new HttpProblemError({ status: 404, title: 'Rescore Chunk Not Found' });
    if (chunk.status === 'DONE') return { completed: true, processed: 0 };
    if (chunk.leaseOwner !== workerId) {
      throw new HttpProblemError({ status: 409, title: 'Chunk Lease Lost' });
    }

    const run = this.getRescoreRun(chunk.runId);
    let processed = 0;
    for (const sheetId of chunk.sheetIds) {
      if (options.crashAfterItems !== undefined && processed >= options.crashAfterItems) {
        return { completed: false, processed };
      }
      this.scoreOneSheet(sheetId, run.keySetVersion, correlationId);
      processed += 1;
    }

    chunk.status = 'DONE';
    chunk.leaseOwner = null;
    chunk.leaseExpiresAtMs = null;
    this.tryFinalizeRescoreRun(run.id, correlationId);
    return { completed: true, processed };
  }

  private tryFinalizeRescoreRun(runId: string, correlationId: string): void {
    const run = this.getRescoreRun(runId);
    if (run.status === 'COMPLETED') return;

    const runChunks = Array.from(this.rescoreChunks.values()).filter((c) => c.runId === runId);
    if (runChunks.some((c) => c.status !== 'DONE')) return;

    const scoresAtVersion = this.getScoresForCycleAndKey(run.examCycleId, run.keySetVersion);
    if (scoresAtVersion.length < run.totalSheets) return;

    let changedCount = 0;
    for (const s of scoresAtVersion) {
      const diffs = this.diffsByApplicant.get(s.applicantId) ?? [];
      if (diffs.some((d) => d.toKeyVersion === run.keySetVersion)) {
        changedCount += 1;
      }
    }

    run.changedSheetsCount = changedCount;
    run.status = 'COMPLETED';
    run.completedAt = this.options.clock.nowIso();

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'scoring.rescore.completed.v1',
        producer: 'parikshahub_scoring_svc',
        aggregateId: run.id,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          rescoreRunId: run.id,
          examCycleId: run.examCycleId,
          keySetVersion: run.keySetVersion,
          totalSheetsScored: scoresAtVersion.length,
          changedSheetsCount: changedCount,
          completedAt: run.completedAt
        }
      })
    );
  }

  getScoresForCycleAndKey(examCycleId: string, keySetVersion: number): ScoreRecord[] {
    const latestPerSheet = new Map<string, ScoreRecord>();
    for (const s of this.scoresByTuple.values()) {
      if (s.examCycleId === examCycleId && s.keySetVersion === keySetVersion) {
        const cur = latestPerSheet.get(s.sheetId);
        if (!cur || s.answersVersion > cur.answersVersion) {
          latestPerSheet.set(s.sheetId, s);
        }
      }
    }
    return Array.from(latestPerSheet.values());
  }

  getProvenance(applicantId: string) {
    const scores = Array.from(this.scoresByTuple.values())
      .filter((s) => s.applicantId === applicantId)
      .sort((a, b) => a.keySetVersion - b.keySetVersion);
    const diffs = this.diffsByApplicant.get(applicantId) ?? [];
    return {
      applicantId,
      scores,
      diffs
    };
  }

  checkInvariants() {
    // INV-04: no duplicate score per (sheet, keySetVersion, answersVersion)
    // INV-05: every score has sheetSha256, objectKey, keySetHash, scoringVersion
    let missingProvenance = false;
    for (const s of this.scoresByTuple.values()) {
      if (!s.sheetSha256 || !s.objectKey || !s.keySetHash || !s.scoringVersion) {
        missingProvenance = true;
      }
    }
    return {
      ok: !missingProvenance,
      checks: [{ name: 'score_provenance_complete', ok: !missingProvenance }]
    };
  }
}
