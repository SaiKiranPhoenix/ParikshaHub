import type { Pool, PoolClient } from 'pg';
import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import {
  EventEnvelopeSchema,
  buildEventEnvelope,
  type EventEnvelope
} from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { consumeIdempotently } from '@parikshahub/inbox';
import type { AnswerOption, KeyItemSpec } from '@parikshahub/marks';
import { enqueueOutboxEvent } from '@parikshahub/outbox';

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
  draftBy?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
  scheduledPublishAt?: string | null;
  postFinalChairmanId?: string | null;
  postFinalReason?: string | null;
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
  lateSubmitted?: boolean;
  decidedAt?: string | null;
}

export interface GroupedObjectionSummary {
  shiftId: ShiftId;
  questionNo: number;
  totalCount: number;
  openCount: number;
  upheldCount: number;
  rejectedCount: number;
  countsByAnswer: Record<AnswerOption, number>;
}

function strField(obj: Record<string, unknown>, key: string, fallback = ''): string {
  const v = obj[key];
  return typeof v === 'string' ? v : fallback;
}

function parseIsoMs(iso: string): number {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(
      iso
    );
  if (!m) return 0;
  const baseMs = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    Number((m[7] ?? '0').slice(0, 3).padEnd(3, '0'))
  );
  if (!m[8]) return baseMs;
  const sign = m[8] === '+' ? 1 : -1;
  return baseMs - sign * (Number(m[9]) * 60 + Number(m[10])) * 60_000;
}

export function computeKeySetHash(papers: readonly KeySetPaper[]): string {
  const canonical = [...papers]
    .sort((a, b) => (a.shiftId < b.shiftId ? -1 : a.shiftId > b.shiftId ? 1 : 0))
    .map((p) => ({
      shiftId: p.shiftId,
      items: [...p.items]
        .sort((a, b) => a.questionNo - b.questionNo)
        .map((it) => ({
          questionNo: it.questionNo,
          status: it.status,
          accepted: [...it.accepted].sort()
        }))
    }));
  return sha256Hex(JSON.stringify(canonical));
}

export function validatePapers(papers: readonly KeySetPaper[]): void {
  const shifts = new Set(papers.map((p) => p.shiftId));
  if (
    papers.length !== 3 ||
    !shifts.has('SHIFT_1') ||
    !shifts.has('SHIFT_2') ||
    !shifts.has('SHIFT_3')
  ) {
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
  private readonly windows = new Map<string, { openAt: string; closeAt: string }>();
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      pool?: Pool;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  setObjectionWindow(examCycleId: string, openAt: string, closeAt: string): void {
    this.windows.set(examCycleId, { openAt, closeAt });
  }

  async setObjectionWindowAsync(
    examCycleId: string,
    openAt: string,
    closeAt: string
  ): Promise<void> {
    this.setObjectionWindow(examCycleId, openAt, closeAt);
    if (!this.options.pool) return;
    await this.options.pool.query(
      `INSERT INTO objection_windows (exam_cycle_id, open_at, close_at, updated_at)
       VALUES ($1, $2::timestamptz, $3::timestamptz, $4::timestamptz)
       ON CONFLICT (exam_cycle_id) DO UPDATE SET
         open_at = EXCLUDED.open_at,
         close_at = EXCLUDED.close_at,
         updated_at = EXCLUDED.updated_at`,
      [examCycleId, openAt, closeAt, this.options.clock.nowIso()]
    );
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

  async listPublishedForCycleAsync(examCycleId: string): Promise<KeySetRecord[]> {
    if (!this.options.pool) return this.listPublishedForCycle(examCycleId);
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      version: number;
      kind: KeySetRecord['kind'];
      status: KeySetRecord['status'];
      content_hash: string;
      papers: KeySetPaper[];
      diff_from_version: number | null;
      changed_questions: KeyQuestionDiff[];
      draft_by: string | null;
      approved_by: string | null;
      approved_at: Date | null;
      scheduled_publish_at: Date | null;
      post_final_chairman_id: string | null;
      post_final_reason: string | null;
      published_at: Date | null;
      finalised_at: Date | null;
    }>(
      `SELECT * FROM key_sets WHERE exam_cycle_id = $1 AND status <> 'DRAFT' ORDER BY version ASC`,
      [examCycleId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      examCycleId: r.exam_cycle_id,
      version: r.version,
      kind: r.kind,
      status: r.status,
      contentHash: r.content_hash,
      papers: r.papers,
      diffFromVersion: r.diff_from_version,
      changedQuestions: r.changed_questions,
      draftBy: r.draft_by,
      approvedBy: r.approved_by,
      approvedAt: r.approved_at ? r.approved_at.toISOString() : null,
      scheduledPublishAt: r.scheduled_publish_at ? r.scheduled_publish_at.toISOString() : null,
      postFinalChairmanId: r.post_final_chairman_id,
      postFinalReason: r.post_final_reason,
      publishedAt: r.published_at ? r.published_at.toISOString() : null,
      finalisedAt: r.finalised_at ? r.finalised_at.toISOString() : null
    }));
  }

  createDraftKeySet(params: {
    examCycleId: string;
    kind: 'PROVISIONAL' | 'REVISED' | 'FINAL';
    papers: KeySetPaper[];
    draftBy?: string;
    scheduledPublishAt?: string;
  }): KeySetRecord {
    validatePapers(params.papers);

    const existing = Array.from(this.keySetsById.values()).filter(
      (k) => k.examCycleId === params.examCycleId
    );
    const hasFinalised = existing.some((k) => k.status === 'FINALISED');
    if (hasFinalised) {
      throw new HttpProblemError({
        status: 409,
        title: 'Final Key Already Published',
        detail: 'Post-final corrections require chairman governance workflow'
      });
    }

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
      draftBy: params.draftBy ?? null,
      approvedBy: null,
      approvedAt: null,
      scheduledPublishAt: params.scheduledPublishAt ?? null,
      publishedAt: null,
      finalisedAt: null
    };

    this.keySetsById.set(ks.id, ks);
    return ks;
  }

  async createDraftKeySetAsync(params: {
    examCycleId: string;
    kind: 'PROVISIONAL' | 'REVISED' | 'FINAL';
    papers: KeySetPaper[];
    draftBy?: string;
    scheduledPublishAt?: string;
  }): Promise<KeySetRecord> {
    if (!this.options.pool) return this.createDraftKeySet(params);
    validatePapers(params.papers);

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const exRes = await client.query<{
        version: number;
        status: KeySetRecord['status'];
        papers: KeySetPaper[];
      }>(
        `SELECT version, status, papers FROM key_sets WHERE exam_cycle_id = $1 ORDER BY version DESC FOR UPDATE`,
        [params.examCycleId]
      );
      if (exRes.rows.some((r) => r.status === 'FINALISED')) {
        throw new HttpProblemError({
          status: 409,
          title: 'Final Key Already Published',
          detail: 'Post-final corrections require chairman governance workflow'
        });
      }

      const maxVersion = exRes.rows[0]?.version ?? 0;
      const prevPublished = exRes.rows.find((r) => r.status !== 'DRAFT');
      const changedQuestions = prevPublished
        ? diffPapers(prevPublished.papers, params.papers)
        : [];

      const id = newUuidV7(this.options.clock.nowMs());
      const contentHash = computeKeySetHash(params.papers);
      const nowIso = this.options.clock.nowIso();

      await client.query(
        `INSERT INTO key_sets (
          id, exam_cycle_id, version, kind, status, content_hash, papers,
          diff_from_version, changed_questions, draft_by, scheduled_publish_at, created_at
        ) VALUES ($1,$2,$3,$4,'DRAFT',$5,$6::jsonb,$7,$8::jsonb,$9,$10::timestamptz,$11::timestamptz)`,
        [
          id,
          params.examCycleId,
          maxVersion + 1,
          params.kind,
          contentHash,
          JSON.stringify(params.papers),
          prevPublished ? prevPublished.version : null,
          JSON.stringify(changedQuestions),
          params.draftBy ?? null,
          params.scheduledPublishAt ?? null,
          nowIso
        ]
      );

      for (const d of changedQuestions) {
        await client.query(
          `INSERT INTO key_changes (
            id, key_set_id, shift_id, question_no, previous_status, new_status,
            previous_accepted, new_accepted
          ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
          [
            newUuidV7(this.options.clock.nowMs()),
            id,
            d.shiftId,
            d.questionNo,
            d.previousStatus,
            d.newStatus,
            JSON.stringify(d.previousAccepted),
            JSON.stringify(d.newAccepted)
          ]
        );
      }

      await client.query('COMMIT');
      return {
        id,
        examCycleId: params.examCycleId,
        version: maxVersion + 1,
        kind: params.kind,
        status: 'DRAFT',
        contentHash,
        papers: params.papers,
        diffFromVersion: prevPublished ? prevPublished.version : null,
        changedQuestions,
        draftBy: params.draftBy ?? null,
        approvedBy: null,
        approvedAt: null,
        scheduledPublishAt: params.scheduledPublishAt ?? null,
        publishedAt: null,
        finalisedAt: null
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  approveDraftKeySet(keySetId: string, approverId: string): KeySetRecord {
    const ks = this.getKeySet(keySetId);
    if (ks.status !== 'DRAFT') {
      throw new HttpProblemError({ status: 409, title: 'KeySet Not Draft' });
    }
    if (ks.draftBy && ks.draftBy === approverId) {
      throw new HttpProblemError({
        status: 409,
        title: 'Four-Eyes Violation',
        detail: 'A second distinct subject expert must approve the draft'
      });
    }
    ks.approvedBy = approverId;
    ks.approvedAt = this.options.clock.nowIso();
    return ks;
  }

  async approveDraftKeySetAsync(keySetId: string, approverId: string): Promise<KeySetRecord> {
    if (!this.options.pool) return this.approveDraftKeySet(keySetId, approverId);
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      version: number;
      kind: KeySetRecord['kind'];
      status: KeySetRecord['status'];
      content_hash: string;
      papers: KeySetPaper[];
      diff_from_version: number | null;
      changed_questions: KeyQuestionDiff[];
      draft_by: string | null;
    }>(`SELECT * FROM key_sets WHERE id = $1`, [keySetId]);
    const r = res.rows[0];
    if (!r) throw new HttpProblemError({ status: 404, title: 'KeySet Not Found' });
    if (r.status !== 'DRAFT') {
      throw new HttpProblemError({ status: 409, title: 'KeySet Not Draft' });
    }
    if (r.draft_by && r.draft_by === approverId) {
      throw new HttpProblemError({
        status: 409,
        title: 'Four-Eyes Violation',
        detail: 'A second distinct subject expert must approve the draft'
      });
    }
    const approvedAt = this.options.clock.nowIso();
    await this.options.pool.query(
      `UPDATE key_sets SET approved_by = $2, approved_at = $3::timestamptz WHERE id = $1`,
      [keySetId, approverId, approvedAt]
    );
    return {
      id: r.id,
      examCycleId: r.exam_cycle_id,
      version: r.version,
      kind: r.kind,
      status: r.status,
      contentHash: r.content_hash,
      papers: r.papers,
      diffFromVersion: r.diff_from_version,
      changedQuestions: r.changed_questions,
      draftBy: r.draft_by,
      approvedBy: approverId,
      approvedAt,
      publishedAt: null,
      finalisedAt: null
    };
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
    if (ks.draftBy && !ks.approvedBy) {
      throw new HttpProblemError({
        status: 409,
        title: 'Four-Eyes Approval Required Before Publish'
      });
    }
    if (ks.scheduledPublishAt && parseIsoMs(ks.scheduledPublishAt) > this.options.clock.nowMs()) {
      throw new HttpProblemError({
        status: 409,
        title: 'Publish Time Not Yet Reached',
        detail: `Scheduled for ${ks.scheduledPublishAt}`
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

  async publishKeySetAsync(keySetId: string, correlationId: string): Promise<KeySetRecord> {
    if (!this.options.pool) return this.publishKeySet(keySetId, correlationId);
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const ks = await this.publishKeySetTx(client, keySetId, correlationId);
      await client.query('COMMIT');
      return ks;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async publishKeySetTx(
    client: PoolClient,
    keySetId: string,
    correlationId: string
  ): Promise<KeySetRecord> {
    const res = await client.query<{
      id: string;
      exam_cycle_id: string;
      version: number;
      kind: KeySetRecord['kind'];
      status: KeySetRecord['status'];
      content_hash: string;
      papers: KeySetPaper[];
      diff_from_version: number | null;
      changed_questions: KeyQuestionDiff[];
      draft_by: string | null;
      approved_by: string | null;
      scheduled_publish_at: Date | null;
    }>(`SELECT * FROM key_sets WHERE id = $1 FOR UPDATE`, [keySetId]);
    const r = res.rows[0];
    if (!r) throw new HttpProblemError({ status: 404, title: 'KeySet Not Found' });
    if (r.status !== 'DRAFT') {
      throw new HttpProblemError({
        status: 409,
        title: 'KeySet Already Published',
        detail: 'Published KeySets are immutable; create a new version instead'
      });
    }
    if (r.draft_by && !r.approved_by) {
      throw new HttpProblemError({
        status: 409,
        title: 'Four-Eyes Approval Required Before Publish'
      });
    }
    if (
      r.scheduled_publish_at &&
      r.scheduled_publish_at.getTime() > this.options.clock.nowMs()
    ) {
      throw new HttpProblemError({
        status: 409,
        title: 'Publish Time Not Yet Reached'
      });
    }

    const publishedAt = this.options.clock.nowIso();
    await client.query(
      `UPDATE key_sets SET status = 'PUBLISHED', published_at = $2::timestamptz WHERE id = $1`,
      [keySetId, publishedAt]
    );
    await enqueueOutboxEvent(
      client,
      buildEventEnvelope({
        type: 'answerkey.version.published.v1',
        producer: 'parikshahub_answerkey_svc',
        aggregateId: r.id,
        aggregateVersion: r.version,
        correlationId,
        clock: this.options.clock,
        payload: {
          keySetId: r.id,
          examCycleId: r.exam_cycle_id,
          version: r.version,
          kind: r.kind,
          contentHash: r.content_hash,
          papers: r.papers.map((p) => ({
            shiftId: p.shiftId,
            items: p.items.map((it) => ({
              questionNo: it.questionNo,
              status: it.status,
              accepted: [...it.accepted]
            }))
          })),
          diffFromVersion: r.diff_from_version,
          changedQuestions: r.changed_questions,
          publishedAt
        }
      })
    );

    return {
      id: r.id,
      examCycleId: r.exam_cycle_id,
      version: r.version,
      kind: r.kind,
      status: 'PUBLISHED',
      contentHash: r.content_hash,
      papers: r.papers,
      diffFromVersion: r.diff_from_version,
      changedQuestions: r.changed_questions,
      publishedAt,
      finalisedAt: null
    };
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

  async finaliseKeySetAsync(keySetId: string, correlationId: string): Promise<KeySetRecord> {
    if (!this.options.pool) return this.finaliseKeySet(keySetId, correlationId);
    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const curRes = await client.query<{ status: KeySetRecord['status'] }>(
        `SELECT status FROM key_sets WHERE id = $1 FOR UPDATE`,
        [keySetId]
      );
      const cur = curRes.rows[0];
      if (!cur) throw new HttpProblemError({ status: 404, title: 'KeySet Not Found' });
      if (cur.status === 'DRAFT') {
        await this.publishKeySetTx(client, keySetId, correlationId);
      }

      const ksRes = await client.query<{
        id: string;
        exam_cycle_id: string;
        version: number;
        status: KeySetRecord['status'];
        content_hash: string;
        papers: KeySetPaper[];
        diff_from_version: number | null;
        changed_questions: KeyQuestionDiff[];
        published_at: Date | null;
        finalised_at: Date | null;
      }>(`SELECT * FROM key_sets WHERE id = $1`, [keySetId]);
      const r = ksRes.rows[0];
      if (!r) throw new HttpProblemError({ status: 404, title: 'KeySet Not Found' });
      if (r.status === 'FINALISED') {
        await client.query('COMMIT');
        return {
          id: r.id,
          examCycleId: r.exam_cycle_id,
          version: r.version,
          kind: 'FINAL',
          status: 'FINALISED',
          contentHash: r.content_hash,
          papers: r.papers,
          diffFromVersion: r.diff_from_version,
          changedQuestions: r.changed_questions,
          publishedAt: r.published_at ? r.published_at.toISOString() : null,
          finalisedAt: r.finalised_at ? r.finalised_at.toISOString() : null
        };
      }

      const finalisedAt = this.options.clock.nowIso();
      await client.query(
        `UPDATE key_sets SET kind = 'FINAL', status = 'FINALISED', finalised_at = $2::timestamptz WHERE id = $1`,
        [keySetId, finalisedAt]
      );
      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'answerkey.version.finalised.v1',
          producer: 'parikshahub_answerkey_svc',
          aggregateId: r.id,
          aggregateVersion: r.version + 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            keySetId: r.id,
            examCycleId: r.exam_cycle_id,
            version: r.version,
            contentHash: r.content_hash,
            finalisedAt
          }
        })
      );
      await client.query('COMMIT');
      return {
        id: r.id,
        examCycleId: r.exam_cycle_id,
        version: r.version,
        kind: 'FINAL',
        status: 'FINALISED',
        contentHash: r.content_hash,
        papers: r.papers,
        diffFromVersion: r.diff_from_version,
        changedQuestions: r.changed_questions,
        publishedAt: r.published_at ? r.published_at.toISOString() : null,
        finalisedAt
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async tickScheduledPublishes(correlationId = 'key-sched'): Promise<number> {
    let count = 0;
    const nowMs = this.options.clock.nowMs();
    for (const ks of this.keySetsById.values()) {
      if (
        ks.status === 'DRAFT' &&
        ks.scheduledPublishAt &&
        parseIsoMs(ks.scheduledPublishAt) <= nowMs &&
        (!ks.draftBy || ks.approvedBy)
      ) {
        this.publishKeySet(ks.id, correlationId);
        count += 1;
      }
    }
    if (this.options.pool) {
      const res = await this.options.pool.query<{ id: string }>(
        `SELECT id FROM key_sets
         WHERE status = 'DRAFT'
           AND scheduled_publish_at IS NOT NULL
           AND scheduled_publish_at <= $1::timestamptz
           AND (draft_by IS NULL OR approved_by IS NOT NULL)`,
        [this.options.clock.nowIso()]
      );
      for (const row of res.rows) {
        await this.publishKeySetAsync(row.id, correlationId);
        count += 1;
      }
    }
    return count;
  }

  async createPostFinalCorrectionAsync(
    params: {
      examCycleId: string;
      papers: KeySetPaper[];
      reason: string;
      callerRole: string;
      chairmanId: string;
    },
    correlationId: string
  ): Promise<KeySetRecord> {
    if (params.callerRole !== 'chairman' && params.callerRole !== 'admin') {
      throw new HttpProblemError({
        status: 403,
        title: 'Chairman Approval Required For Post-Final Correction'
      });
    }
    validatePapers(params.papers);

    if (!this.options.pool) {
      const existing = Array.from(this.keySetsById.values()).filter(
        (k) => k.examCycleId === params.examCycleId
      );
      const maxVersion = existing.reduce((m, k) => Math.max(m, k.version), 0);
      const prevPub = existing
        .filter((k) => k.status !== 'DRAFT')
        .sort((a, b) => b.version - a.version)[0];
      const changedQuestions = prevPub ? diffPapers(prevPub.papers, params.papers) : [];
      const nowIso = this.options.clock.nowIso();
      const ks: KeySetRecord = {
        id: newUuidV7(this.options.clock.nowMs()),
        examCycleId: params.examCycleId,
        version: maxVersion + 1,
        kind: 'FINAL',
        status: 'FINALISED',
        contentHash: computeKeySetHash(params.papers),
        papers: params.papers,
        diffFromVersion: prevPub ? prevPub.version : null,
        changedQuestions,
        postFinalChairmanId: params.chairmanId,
        postFinalReason: params.reason,
        publishedAt: nowIso,
        finalisedAt: nowIso
      };
      this.keySetsById.set(ks.id, ks);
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
            publishedAt: nowIso
          }
        })
      );
      return ks;
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const exRes = await client.query<{
        version: number;
        status: KeySetRecord['status'];
        papers: KeySetPaper[];
      }>(
        `SELECT version, status, papers FROM key_sets WHERE exam_cycle_id = $1 ORDER BY version DESC FOR UPDATE`,
        [params.examCycleId]
      );
      const maxVersion = exRes.rows[0]?.version ?? 0;
      const prevPub = exRes.rows.find((r) => r.status !== 'DRAFT');
      const changedQuestions = prevPub ? diffPapers(prevPub.papers, params.papers) : [];
      const id = newUuidV7(this.options.clock.nowMs());
      const contentHash = computeKeySetHash(params.papers);
      const nowIso = this.options.clock.nowIso();

      await client.query(
        `INSERT INTO key_sets (
          id, exam_cycle_id, version, kind, status, content_hash, papers,
          diff_from_version, changed_questions, post_final_chairman_id, post_final_reason,
          published_at, finalised_at, created_at
        ) VALUES ($1,$2,$3,'FINAL','FINALISED',$4,$5::jsonb,$6,$7::jsonb,$8,$9,$10::timestamptz,$10::timestamptz,$10::timestamptz)`,
        [
          id,
          params.examCycleId,
          maxVersion + 1,
          contentHash,
          JSON.stringify(params.papers),
          prevPub ? prevPub.version : null,
          JSON.stringify(changedQuestions),
          params.chairmanId,
          params.reason,
          nowIso
        ]
      );
      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'answerkey.version.published.v1',
          producer: 'parikshahub_answerkey_svc',
          aggregateId: id,
          aggregateVersion: maxVersion + 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            keySetId: id,
            examCycleId: params.examCycleId,
            version: maxVersion + 1,
            kind: 'FINAL',
            contentHash,
            papers: params.papers.map((p) => ({
              shiftId: p.shiftId,
              items: p.items.map((it) => ({
                questionNo: it.questionNo,
                status: it.status,
                accepted: [...it.accepted]
              }))
            })),
            diffFromVersion: prevPub ? prevPub.version : null,
            changedQuestions,
            publishedAt: nowIso
          }
        })
      );
      await client.query('COMMIT');
      return {
        id,
        examCycleId: params.examCycleId,
        version: maxVersion + 1,
        kind: 'FINAL',
        status: 'FINALISED',
        contentHash,
        papers: params.papers,
        diffFromVersion: prevPub ? prevPub.version : null,
        changedQuestions,
        postFinalChairmanId: params.chairmanId,
        postFinalReason: params.reason,
        publishedAt: nowIso,
        finalisedAt: nowIso
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  registerPaidObjection(
    params: {
      objectionFeeLineId: string;
      applicantId: string;
      examCycleId: string;
      shiftId: ShiftId;
      questionNo: number;
      claimedAnswer: AnswerOption;
      settledAt?: string;
    },
    correlationId = 'obj-reg'
  ): ObjectionRecord {
    const existing = this.objections.get(params.objectionFeeLineId);
    if (existing) return existing;

    const win = this.windows.get(params.examCycleId);
    const settledMs = params.settledAt ? parseIsoMs(params.settledAt) : this.options.clock.nowMs();
    const isLate = Boolean(
      win && (settledMs < parseIsoMs(win.openAt) || settledMs > parseIsoMs(win.closeAt))
    );

    const rec: ObjectionRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      objectionFeeLineId: params.objectionFeeLineId,
      applicantId: params.applicantId,
      examCycleId: params.examCycleId,
      shiftId: params.shiftId,
      questionNo: params.questionNo,
      claimedAnswer: params.claimedAnswer,
      status: isLate ? 'REJECTED' : 'OPEN',
      lateSubmitted: isLate,
      decidedAt: isLate ? this.options.clock.nowIso() : null
    };
    this.objections.set(rec.objectionFeeLineId, rec);

    if (isLate) {
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'answerkey.objection.decided.v1',
          producer: 'parikshahub_answerkey_svc',
          aggregateId: rec.id,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            objectionId: rec.id,
            objectionFeeLineId: rec.objectionFeeLineId,
            applicantId: rec.applicantId,
            examCycleId: rec.examCycleId,
            shiftId: rec.shiftId,
            questionNo: rec.questionNo,
            outcome: 'REJECTED',
            decidedAt: this.options.clock.nowIso()
          }
        })
      );
    }

    return rec;
  }

  async consumeBrokerEvent(rawEvent: unknown): Promise<{ handled: boolean; deduped: boolean }> {
    const parsed = EventEnvelopeSchema.safeParse(rawEvent);
    if (!parsed.success) return { handled: false, deduped: false };
    const env = parsed.data;
    const p = env.payload;

    if (!this.options.pool) {
      if (env.type === 'control.exam-config.published.v1') {
        const w = (p['windows'] ?? p['window']) as
          | { objectionOpenAt?: string; objectionCloseAt?: string }
          | undefined;
        const examCycleId = strField(p, 'examCycleId');
        if (examCycleId && w?.objectionOpenAt && w.objectionCloseAt) {
          this.setObjectionWindow(examCycleId, w.objectionOpenAt, w.objectionCloseAt);
        }
      } else if (env.type === 'payment.objection-fee.settled.v1') {
        const lines = (p['lines'] as Array<{
          objectionFeeLineId: string;
          shiftId: ShiftId;
          questionNo: number;
          claimedAnswer: AnswerOption;
        }> | undefined) ?? [];
        for (const l of lines) {
          this.registerPaidObjection(
            {
              objectionFeeLineId: l.objectionFeeLineId,
              applicantId: strField(p, 'applicantId'),
              examCycleId: strField(p, 'examCycleId'),
              shiftId: l.shiftId,
              questionNo: l.questionNo,
              claimedAnswer: l.claimedAnswer,
              settledAt: strField(p, 'settledAt')
            },
            env.correlationId
          );
        }
      }
      return { handled: true, deduped: false };
    }

    const client = await this.options.pool.connect();
    let res: { processed: boolean; duplicate: boolean };
    try {
      await client.query('BEGIN');
      res = await consumeIdempotently(
        client,
        { eventId: env.id, consumer: 'answerkey_svc', clock: this.options.clock },
        async () => {
          const nowIso = this.options.clock.nowIso();
          if (env.type === 'control.exam-config.published.v1') {
            const w = (p['windows'] ?? p['window']) as
              | { objectionOpenAt?: string; objectionCloseAt?: string }
              | undefined;
            const examCycleId = strField(p, 'examCycleId');
            if (examCycleId && w?.objectionOpenAt && w.objectionCloseAt) {
              await client.query(
                `INSERT INTO objection_windows (exam_cycle_id, open_at, close_at, updated_at)
                 VALUES ($1,$2::timestamptz,$3::timestamptz,$4::timestamptz)
                 ON CONFLICT (exam_cycle_id) DO UPDATE SET
                   open_at = EXCLUDED.open_at,
                   close_at = EXCLUDED.close_at,
                   updated_at = EXCLUDED.updated_at`,
                [examCycleId, w.objectionOpenAt, w.objectionCloseAt, nowIso]
              );
            }
          } else if (env.type === 'payment.objection-fee.settled.v1') {
            const examCycleId = strField(p, 'examCycleId');
            const applicantId = strField(p, 'applicantId');
            const settledAt = strField(p, 'settledAt', nowIso);
            const winRes = await client.query<{ open_at: Date; close_at: Date }>(
              `SELECT open_at, close_at FROM objection_windows WHERE exam_cycle_id = $1`,
              [examCycleId]
            );
            const w = winRes.rows[0];
            const settledMs = parseIsoMs(settledAt);
            const isLate = Boolean(
              w && (settledMs < w.open_at.getTime() || settledMs > w.close_at.getTime())
            );
            const lines = (p['lines'] as Array<{
              objectionFeeLineId: string;
              shiftId: ShiftId;
              questionNo: number;
              claimedAnswer: AnswerOption;
            }> | undefined) ?? [];

            for (const l of lines) {
              const objId = newUuidV7(this.options.clock.nowMs());
              const ins = await client.query<{ id: string }>(
                `INSERT INTO objections (
                  id, objection_fee_line_id, applicant_id, exam_cycle_id, shift_id,
                  question_no, claimed_answer, status, late_submitted, decided_at, created_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::timestamptz)
                ON CONFLICT (objection_fee_line_id) DO NOTHING
                RETURNING id`,
                [
                  objId,
                  l.objectionFeeLineId,
                  applicantId,
                  examCycleId,
                  l.shiftId,
                  l.questionNo,
                  l.claimedAnswer,
                  isLate ? 'REJECTED' : 'OPEN',
                  isLate,
                  isLate ? nowIso : null,
                  nowIso
                ]
              );
              if (isLate && ins.rowCount && ins.rowCount > 0) {
                await enqueueOutboxEvent(
                  client,
                  buildEventEnvelope({
                    type: 'answerkey.objection.decided.v1',
                    producer: 'parikshahub_answerkey_svc',
                    aggregateId: objId,
                    aggregateVersion: 1,
                    correlationId: env.correlationId,
                    clock: this.options.clock,
                    payload: {
                      objectionId: objId,
                      objectionFeeLineId: l.objectionFeeLineId,
                      applicantId,
                      examCycleId,
                      shiftId: l.shiftId,
                      questionNo: l.questionNo,
                      outcome: 'REJECTED',
                      decidedAt: nowIso
                    }
                  })
                );
              }
            }
          }
        }
      );
      await client.query('COMMIT');
      return { handled: true, deduped: res.duplicate };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * D-12: Upheld if objector's claimed answer is in revised accepted set OR question is dropped.
   */
  decideObjectionsAgainstKeySet(
    keySetId: string,
    correlationId: string
  ): { upheld: number; rejected: number } {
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
      obj.decidedAt = this.options.clock.nowIso();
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
            decidedAt: obj.decidedAt
          }
        })
      );
    }

    return { upheld, rejected };
  }

  async decideQuestionAsync(
    params: {
      examCycleId: string;
      shiftId: ShiftId;
      questionNo: number;
      mode: 'UPHOLD_ACCEPTED' | 'DROP_QUESTION' | 'REJECT';
      newAccepted?: AnswerOption[];
      decidedBy?: string;
    },
    correlationId: string
  ): Promise<{ upheld: number; rejected: number }> {
    const acceptedSet = params.newAccepted ?? [];
    const nowIso = this.options.clock.nowIso();

    if (!this.options.pool) {
      let upheld = 0;
      let rejected = 0;
      for (const obj of this.objections.values()) {
        if (
          obj.examCycleId !== params.examCycleId ||
          obj.shiftId !== params.shiftId ||
          obj.questionNo !== params.questionNo ||
          obj.status !== 'OPEN'
        ) {
          continue;
        }
        const isUpheld =
          params.mode === 'DROP_QUESTION' ||
          (params.mode === 'UPHOLD_ACCEPTED' && acceptedSet.includes(obj.claimedAnswer));
        obj.status = isUpheld ? 'UPHELD' : 'REJECTED';
        obj.decidedAt = nowIso;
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
              decidedAt: nowIso
            }
          })
        );
      }
      return { upheld, rejected };
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      const rowsRes = await client.query<{
        id: string;
        objection_fee_line_id: string;
        applicant_id: string;
        claimed_answer: AnswerOption;
      }>(
        `SELECT id, objection_fee_line_id, applicant_id, claimed_answer
         FROM objections
         WHERE exam_cycle_id = $1 AND shift_id = $2 AND question_no = $3 AND status = 'OPEN'
         FOR UPDATE`,
        [params.examCycleId, params.shiftId, params.questionNo]
      );

      let upheld = 0;
      let rejected = 0;
      for (const obj of rowsRes.rows) {
        const isUpheld =
          params.mode === 'DROP_QUESTION' ||
          (params.mode === 'UPHOLD_ACCEPTED' && acceptedSet.includes(obj.claimed_answer));
        const outcome: 'UPHELD' | 'REJECTED' = isUpheld ? 'UPHELD' : 'REJECTED';
        if (isUpheld) upheld += 1;
        else rejected += 1;

        await client.query(
          `UPDATE objections SET status = $2, decided_at = $3::timestamptz, decided_by = $4 WHERE id = $1`,
          [obj.id, outcome, nowIso, params.decidedBy ?? 'expert']
        );
        await enqueueOutboxEvent(
          client,
          buildEventEnvelope({
            type: 'answerkey.objection.decided.v1',
            producer: 'parikshahub_answerkey_svc',
            aggregateId: obj.id,
            aggregateVersion: 1,
            correlationId,
            clock: this.options.clock,
            payload: {
              objectionId: obj.id,
              objectionFeeLineId: obj.objection_fee_line_id,
              applicantId: obj.applicant_id,
              examCycleId: params.examCycleId,
              shiftId: params.shiftId,
              questionNo: params.questionNo,
              outcome,
              decidedAt: nowIso
            }
          })
        );
      }
      await client.query('COMMIT');
      return { upheld, rejected };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getGroupedObjectionsAsync(examCycleId: string): Promise<GroupedObjectionSummary[]> {
    const groups = new Map<string, GroupedObjectionSummary>();
    const addRow = (r: {
      shiftId: ShiftId;
      questionNo: number;
      claimedAnswer: AnswerOption;
      status: ObjectionRecord['status'];
    }) => {
      const k = `${r.shiftId}:${String(r.questionNo)}`;
      let g = groups.get(k);
      if (!g) {
        g = {
          shiftId: r.shiftId,
          questionNo: r.questionNo,
          totalCount: 0,
          openCount: 0,
          upheldCount: 0,
          rejectedCount: 0,
          countsByAnswer: { A: 0, B: 0, C: 0, D: 0 }
        };
        groups.set(k, g);
      }
      g.totalCount += 1;
      if (r.status === 'OPEN') g.openCount += 1;
      else if (r.status === 'UPHELD') g.upheldCount += 1;
      else g.rejectedCount += 1;
      g.countsByAnswer[r.claimedAnswer] += 1;
    };

    if (!this.options.pool) {
      for (const o of this.objections.values()) {
        if (o.examCycleId === examCycleId) addRow(o);
      }
    } else {
      const res = await this.options.pool.query<{
        shift_id: ShiftId;
        question_no: number;
        claimed_answer: AnswerOption;
        status: ObjectionRecord['status'];
      }>(
        `SELECT shift_id, question_no, claimed_answer, status FROM objections WHERE exam_cycle_id = $1`,
        [examCycleId]
      );
      for (const r of res.rows) {
        addRow({
          shiftId: r.shift_id,
          questionNo: r.question_no,
          claimedAnswer: r.claimed_answer,
          status: r.status
        });
      }
    }

    return Array.from(groups.values()).sort(
      (a, b) => (a.shiftId < b.shiftId ? -1 : a.shiftId > b.shiftId ? 1 : a.questionNo - b.questionNo)
    );
  }

  async listCandidateObjectionsAsync(applicantId: string, examCycleId?: string): Promise<ObjectionRecord[]> {
    if (!this.options.pool) {
      return Array.from(this.objections.values()).filter(
        (o) => o.applicantId === applicantId && (!examCycleId || o.examCycleId === examCycleId)
      );
    }
    const res = await this.options.pool.query<{
      id: string;
      objection_fee_line_id: string;
      applicant_id: string;
      exam_cycle_id: string;
      shift_id: ShiftId;
      question_no: number;
      claimed_answer: AnswerOption;
      status: ObjectionRecord['status'];
      late_submitted: boolean;
      decided_at: Date | null;
    }>(
      `SELECT * FROM objections WHERE applicant_id = $1 ${examCycleId ? 'AND exam_cycle_id = $2' : ''} ORDER BY created_at DESC`,
      examCycleId ? [applicantId, examCycleId] : [applicantId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      objectionFeeLineId: r.objection_fee_line_id,
      applicantId: r.applicant_id,
      examCycleId: r.exam_cycle_id,
      shiftId: r.shift_id,
      questionNo: r.question_no,
      claimedAnswer: r.claimed_answer,
      status: r.status,
      lateSubmitted: r.late_submitted,
      decidedAt: r.decided_at ? r.decided_at.toISOString() : null
    }));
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

  async checkInvariantsAsync() {
    if (!this.options.pool) return this.checkInvariants();
    const res = await this.options.pool.query<{
      content_hash: string;
      papers: KeySetPaper[];
    }>(`SELECT content_hash, papers FROM key_sets WHERE status <> 'DRAFT'`);
    let hashValid = true;
    for (const r of res.rows) {
      if (computeKeySetHash(r.papers) !== r.content_hash) {
        hashValid = false;
        break;
      }
    }
    return {
      ok: hashValid,
      checks: [{ name: 'published_keysets_immutable_hash', ok: hashValid }]
    };
  }
}
