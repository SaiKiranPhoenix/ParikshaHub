import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import type { AnswerOption, KeyItemSpec } from '@parikshahub/marks';

export type ShiftId = 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';

export interface KeySetPaper {
  shiftId: ShiftId;
  items: KeyItemSpec[];
}

export interface KeyQuestionDiff {
  shiftId: ShiftId;
  questionNo: number;
  previousStatus: 'ACTIVE' | 'DROPPED';
  newStatus: 'ACTIVE' | 'DROPPED';
  previousAccepted: AnswerOption[];
  newAccepted: AnswerOption[];
}

export interface KeySetRecord {
  id: string;
  examCycleId: string;
  version: number;
  kind: 'PROVISIONAL' | 'REVISED' | 'FINAL';
  status: 'DRAFT' | 'PUBLISHED' | 'FINALISED';
  contentHash: string;
  papers: KeySetPaper[];
  diffFromVersion: number | null;
  changedQuestions: KeyQuestionDiff[];
  publishedAt: string | null;
  finalisedAt: string | null;
}

export interface ObjectionRecord {
  id: string;
  objectionFeeLineId: string;
  applicantId: string;
  examCycleId: string;
  shiftId: ShiftId;
  questionNo: number;
  claimedAnswer: AnswerOption;
  status: 'OPEN' | 'UPHELD' | 'REJECTED';
}

export function computeKeySetHash(papers: readonly KeySetPaper[]): string {
  const ordered = [...papers].sort((a, b) => (a.shiftId < b.shiftId ? -1 : 1));
  return sha256Hex(JSON.stringify(ordered));
}

export function validatePapers(papers: readonly KeySetPaper[]): void {
  const shifts = new Set(papers.map((p) => p.shiftId));
  if (papers.length !== 3 || !shifts.has('SHIFT_1') || !shifts.has('SHIFT_2') || !shifts.has('SHIFT_3')) {
    throw new HttpProblemError({
      status: 400,
      title: 'Incomplete KeySet',
      detail: 'A KeySet must cover SHIFT_1, SHIFT_2, and SHIFT_3 atomically'
    });
  }
  for (const paper of papers) {
    if (paper.items.length !== 150) {
      throw new HttpProblemError({
        status: 400,
        title: 'Invalid Paper Length',
        detail: `Paper ${paper.shiftId} must have exactly 150 items`
      });
    }
    for (const item of paper.items) {
      if (item.status === 'ACTIVE' && item.accepted.length === 0) {
        throw new HttpProblemError({
          status: 400,
          title: 'Invalid Active Question',
          detail: `${paper.shiftId} Q${String(item.questionNo)} active item must have >= 1 accepted answer`
        });
      }
    }
  }
}

export function diffPapers(
  prevPapers: readonly KeySetPaper[],
  nextPapers: readonly KeySetPaper[]
): KeyQuestionDiff[] {
  const diffs: KeyQuestionDiff[] = [];
  const prevByShift = new Map(prevPapers.map((p) => [p.shiftId, p]));
  for (const nextP of nextPapers) {
    const prevP = prevByShift.get(nextP.shiftId);
    if (!prevP) continue;
    const prevItems = new Map(prevP.items.map((it) => [it.questionNo, it]));
    for (const nextIt of nextP.items) {
      const prevIt = prevItems.get(nextIt.questionNo);
      if (!prevIt) continue;
      const prevAcc = [...prevIt.accepted].sort().join(',');
      const nextAcc = [...nextIt.accepted].sort().join(',');
      if (prevIt.status !== nextIt.status || prevAcc !== nextAcc) {
        diffs.push({
          shiftId: nextP.shiftId,
          questionNo: nextIt.questionNo,
          previousStatus: prevIt.status,
          newStatus: nextIt.status,
          previousAccepted: [...prevIt.accepted],
          newAccepted: [...nextIt.accepted]
        });
      }
    }
  }
  return diffs;
}

export class AnswerKeyService {
  private readonly keySetsById = new Map<string, KeySetRecord>();
  private readonly objections = new Map<string, ObjectionRecord>();
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(private readonly options: { clock: Clock }) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getKeySet(id: string): KeySetRecord {
    const ks = this.keySetsById.get(id);
    if (!ks) throw new HttpProblemError({ status: 404, title: 'KeySet Not Found' });
    return ks;
  }

  listPublishedForCycle(examCycleId: string): KeySetRecord[] {
    return Array.from(this.keySetsById.values())
      .filter((k) => k.examCycleId === examCycleId && k.status !== 'DRAFT')
      .sort((a, b) => a.version - b.version);
  }

  createDraftKeySet(params: {
    examCycleId: string;
    kind: 'PROVISIONAL' | 'REVISED' | 'FINAL';
    papers: KeySetPaper[];
  }): KeySetRecord {
    validatePapers(params.papers);

    const existing = Array.from(this.keySetsById.values()).filter(
      (k) => k.examCycleId === params.examCycleId
    );
    const maxVersion = existing.reduce((m, k) => Math.max(m, k.version), 0);
    const prevPublished = existing
      .filter((k) => k.status !== 'DRAFT')
      .sort((a, b) => b.version - a.version)[0];

    const changedQuestions = prevPublished
      ? diffPapers(prevPublished.papers, params.papers)
      : [];

    const ks: KeySetRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      examCycleId: params.examCycleId,
      version: maxVersion + 1,
      kind: params.kind,
      status: 'DRAFT',
      contentHash: computeKeySetHash(params.papers),
      papers: params.papers.map((p) => ({
        shiftId: p.shiftId,
        items: p.items.map((it) => ({ ...it, accepted: [...it.accepted] }))
      })),
      diffFromVersion: prevPublished ? prevPublished.version : null,
      changedQuestions,
      publishedAt: null,
      finalisedAt: null
    };

    this.keySetsById.set(ks.id, ks);
    return ks;
  }

  publishKeySet(keySetId: string, correlationId: string): KeySetRecord {
    const ks = this.getKeySet(keySetId);
    if (ks.status !== 'DRAFT') {
      throw new HttpProblemError({
        status: 409,
        title: 'KeySet Already Published',
        detail: 'Published KeySets are immutable; create a new version instead'
      });
    }

    ks.status = 'PUBLISHED';
    ks.publishedAt = this.options.clock.nowIso();

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'answerkey.version.published.v1',
        producer: 'parikshahub_answerkey_svc',
        aggregateId: ks.id,
        aggregateVersion: ks.version,
        correlationId,
        clock: this.options.clock,
        payload: {
          keySetId: ks.id,
          examCycleId: ks.examCycleId,
          version: ks.version,
          kind: ks.kind,
          contentHash: ks.contentHash,
          papers: ks.papers.map((p) => ({
            shiftId: p.shiftId,
            items: p.items.map((it) => ({
              questionNo: it.questionNo,
              status: it.status,
              accepted: [...it.accepted]
            }))
          })),
          diffFromVersion: ks.diffFromVersion,
          changedQuestions: ks.changedQuestions,
          publishedAt: ks.publishedAt
        }
      })
    );

    return ks;
  }

  finaliseKeySet(keySetId: string, correlationId: string): KeySetRecord {
    const ks = this.getKeySet(keySetId);
    if (ks.status === 'DRAFT') {
      this.publishKeySet(keySetId, correlationId);
    }
    if (ks.status === 'FINALISED') return ks;

    ks.kind = 'FINAL';
    ks.status = 'FINALISED';
    ks.finalisedAt = this.options.clock.nowIso();

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'answerkey.version.finalised.v1',
        producer: 'parikshahub_answerkey_svc',
        aggregateId: ks.id,
        aggregateVersion: ks.version + 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          keySetId: ks.id,
          examCycleId: ks.examCycleId,
          version: ks.version,
          contentHash: ks.contentHash,
          finalisedAt: ks.finalisedAt
        }
      })
    );

    return ks;
  }

  registerPaidObjection(params: {
    objectionFeeLineId: string;
    applicantId: string;
    examCycleId: string;
    shiftId: ShiftId;
    questionNo: number;
    claimedAnswer: AnswerOption;
  }): ObjectionRecord {
    const existing = this.objections.get(params.objectionFeeLineId);
    if (existing) return existing;

    const rec: ObjectionRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      objectionFeeLineId: params.objectionFeeLineId,
      applicantId: params.applicantId,
      examCycleId: params.examCycleId,
      shiftId: params.shiftId,
      questionNo: params.questionNo,
      claimedAnswer: params.claimedAnswer,
      status: 'OPEN'
    };
    this.objections.set(rec.objectionFeeLineId, rec);
    return rec;
  }

  /**
   * D-12: Upheld if objector's claimed answer is in revised accepted set OR question is dropped.
   */
  decideObjectionsAgainstKeySet(keySetId: string, correlationId: string): {
    upheld: number;
    rejected: number;
  } {
    const ks = this.getKeySet(keySetId);
    let upheld = 0;
    let rejected = 0;

    for (const obj of this.objections.values()) {
      if (obj.examCycleId !== ks.examCycleId || obj.status !== 'OPEN') continue;
      const paper = ks.papers.find((p) => p.shiftId === obj.shiftId);
      const item = paper?.items.find((i) => i.questionNo === obj.questionNo);
      if (!item) continue;

      const isUpheld =
        item.status === 'DROPPED' || item.accepted.includes(obj.claimedAnswer);
      obj.status = isUpheld ? 'UPHELD' : 'REJECTED';
      if (isUpheld) upheld += 1;
      else rejected += 1;

      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'answerkey.objection.decided.v1',
          producer: 'parikshahub_answerkey_svc',
          aggregateId: obj.id,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            objectionId: obj.id,
            objectionFeeLineId: obj.objectionFeeLineId,
            applicantId: obj.applicantId,
            examCycleId: obj.examCycleId,
            shiftId: obj.shiftId,
            questionNo: obj.questionNo,
            outcome: obj.status,
            decidedAt: this.options.clock.nowIso()
          }
        })
      );
    }

    return { upheld, rejected };
  }

  checkInvariants() {
    let hashValid = true;
    for (const ks of this.keySetsById.values()) {
      if (ks.status !== 'DRAFT' && computeKeySetHash(ks.papers) !== ks.contentHash) {
        hashValid = false;
      }
    }
    return {
      ok: hashValid,
      checks: [{ name: 'published_keysets_immutable_hash', ok: hashValid }]
    };
  }
}
