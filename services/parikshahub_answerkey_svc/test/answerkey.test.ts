import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import { createLogger } from '@parikshahub/telemetry';
import { buildKeyItems, createSeededRng } from '@parikshahub/testkit';
import { buildApp } from '../src/app.js';
import { AnswerKeyService, type KeySetPaper } from '../src/service.js';

const CYCLE_ID = '01950000-0000-7000-8000-000000000001';

function make3ShiftPapers(seed: number): KeySetPaper[] {
  const rng = createSeededRng(seed);
  return [
    { shiftId: 'SHIFT_1', items: buildKeyItems(rng, 150) },
    { shiftId: 'SHIFT_2', items: buildKeyItems(rng, 150) },
    { shiftId: 'SHIFT_3', items: buildKeyItems(rng, 150) }
  ];
}

describe('parikshahub_answerkey_svc (KEY-01..KEY-14)', () => {
  it('KEY-02/03/04/12 (SC-10): validates paper rules, enforces immutability, and produces exact diff manifest on revision', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const svc = new AnswerKeyService({ clock });

    // Validation fails when an ACTIVE question has empty accepted options
    const badPapers = make3ShiftPapers(5);
    badPapers[0]!.items[0]!.accepted = [];
    expect(() =>
      svc.createDraftKeySet({ examCycleId: CYCLE_ID, kind: 'PROVISIONAL', papers: badPapers })
    ).toThrow();

    // Multi-correct ACTIVE (['A','C']) and DROPPED ([]) are valid
    const papersV1 = make3ShiftPapers(77);
    papersV1[0]!.items[9]!.accepted = ['A', 'C'];
    const draft1 = svc.createDraftKeySet({
      examCycleId: CYCLE_ID,
      kind: 'PROVISIONAL',
      papers: papersV1
    });
    const pub1 = svc.publishKeySet(draft1.id, 'corr-1');
    expect(pub1.version).toBe(1);

    // Re-publishing immutable v1 fails with 409
    expect(() => svc.publishKeySet(pub1.id, 'corr-1b')).toThrow();

    // Create v2: change 3 answers on SHIFT_1 (Q1, Q2, Q3) and drop Q4
    const papersV2: KeySetPaper[] = papersV1.map((p) => ({
      shiftId: p.shiftId,
      items: p.items.map((it) => ({ ...it, accepted: [...it.accepted] }))
    }));
    const s1 = papersV2.find((p) => p.shiftId === 'SHIFT_1')!;
    s1.items[0]!.accepted = [s1.items[0]!.accepted[0] === 'A' ? 'B' : 'A'];
    s1.items[1]!.accepted = [s1.items[1]!.accepted[0] === 'C' ? 'D' : 'C'];
    s1.items[2]!.accepted = [s1.items[2]!.accepted[0] === 'B' ? 'D' : 'B'];
    s1.items[3]!.status = 'DROPPED';
    s1.items[3]!.accepted = [];

    const draft2 = svc.createDraftKeySet({
      examCycleId: CYCLE_ID,
      kind: 'REVISED',
      papers: papersV2
    });
    const pub2 = svc.finaliseKeySet(draft2.id, 'corr-2');

    expect(pub2.version).toBe(2);
    expect(pub2.diffFromVersion).toBe(1);
    expect(pub2.changedQuestions).toHaveLength(4);
    expect(pub2.changedQuestions.filter((d) => d.newStatus === 'DROPPED')).toHaveLength(1);
    expect(svc.getEmittedEvents().some((e) => e.type === 'answerkey.version.finalised.v1')).toBe(
      true
    );
    expect(svc.checkInvariants().ok).toBe(true);
  });

  it('KEY-05/06/07/08/09/10/13/14: four-eyes approval, scheduled Clock publish, objection window/late reject, grouped expert review, candidate APIs, chairman post-final governance', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const svc = new AnswerKeyService({ clock });
    const app = buildApp({
      serviceName: 'parikshahub_answerkey_svc',
      answerKey: svc,
      logger: createLogger({ service: 'answerkey-test', level: 'silent' }),
      isReady: async () => true
    });

    const scheduledIso = new VirtualClock(clock.nowMs() + 60_000, { frozen: true }).nowIso();
    const papers = make3ShiftPapers(22);

    // Expert-1 drafts provisional key scheduled +60s
    const createRes = await request(app)
      .post('/answerkeys')
      .set('x-principal-id', 'expert-1')
      .send({
        examCycleId: CYCLE_ID,
        kind: 'PROVISIONAL',
        papers,
        scheduledPublishAt: scheduledIso,
        requireFourEyes: true
      });
    expect(createRes.status).toBe(201);
    const ksId = createRes.body.id as string;

    // Publishing before four-eyes approval or self-approval by expert-1 fails with 409
    const unapprovedPub = await request(app).post(`/answerkeys/${ksId}/publish`).send({});
    expect(unapprovedPub.status).toBe(409);

    const selfApprove = await request(app)
      .post(`/answerkeys/${ksId}/approve`)
      .set('x-principal-id', 'expert-1')
      .send({});
    expect(selfApprove.status).toBe(409);

    // Second distinct expert approves
    const approveRes = await request(app)
      .post(`/answerkeys/${ksId}/approve`)
      .set('x-principal-id', 'expert-2')
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.approvedBy).toBe('expert-2');

    // Scheduled publish stays pending until Clock passes scheduledIso
    expect(await svc.tickScheduledPublishes('tick-before')).toBe(0);
    clock.advanceBy(65_000);
    expect(await svc.tickScheduledPublishes('tick-after')).toBe(1);

    // Set objection window via control.exam-config.published.v1 broker event
    const winOpen = new VirtualClock(clock.nowMs() - 10_000, { frozen: true }).nowIso();
    const winClose = new VirtualClock(clock.nowMs() + 120_000, { frozen: true }).nowIso();
    const tPast = new VirtualClock(clock.nowMs() - 100_000, { frozen: true }).nowIso();
    const tFuture = new VirtualClock(clock.nowMs() + 500_000, { frozen: true }).nowIso();
    await svc.consumeBrokerEvent(
      buildEventEnvelope({
        type: 'control.exam-config.published.v1',
        producer: 'parikshahub_control_svc',
        aggregateId: CYCLE_ID,
        aggregateVersion: 1,
        correlationId: 'cfg-1',
        clock,
        payload: {
          examCycleId: CYCLE_ID,
          version: 1,
          name: 'ParikshaHub 2026',
          feePaise: 50_000,
          objectionFeePaise: 25_000,
          windows: {
            applicationOpenAt: tPast,
            applicationCloseAt: tPast,
            correctionCloseAt: tPast,
            allocationFreezeAt: tPast,
            admitCardReleaseAt: tPast,
            objectionOpenAt: winOpen,
            objectionCloseAt: winClose,
            resultPublishAt: tFuture
          }
        }
      })
    );

    const cand1 = '01950000-0000-7000-8000-000000000201';
    const cand2 = '01950000-0000-7000-8000-000000000202';
    const settledOk = buildEventEnvelope({
      type: 'payment.objection-fee.settled.v1',
      producer: 'parikshahub_payments_svc',
      aggregateId: cand1,
      aggregateVersion: 1,
      correlationId: 'pay-obj-1',
      clock,
      payload: {
        paymentAttemptId: '01950000-0000-7000-8000-00000000f001',
        examCycleId: CYCLE_ID,
        applicantId: cand1,
        totalAmountPaise: 50_000,
        settledAt: clock.nowIso(),
        lines: [
          {
            objectionFeeLineId: '01950000-0000-7000-8000-000000001001',
            shiftId: 'SHIFT_1',
            questionNo: 5,
            claimedAnswer: 'B'
          },
          {
            objectionFeeLineId: '01950000-0000-7000-8000-000000001002',
            shiftId: 'SHIFT_1',
            questionNo: 5,
            claimedAnswer: 'D'
          }
        ]
      }
    });
    await svc.consumeBrokerEvent(settledOk);
    // Duplicate line/event idempotent
    await svc.consumeBrokerEvent(settledOk);

    // Late objection after close window auto-rejected + emits decided event
    const lateAt = new VirtualClock(clock.nowMs() + 200_000, { frozen: true }).nowIso();
    await svc.consumeBrokerEvent(
      buildEventEnvelope({
        type: 'payment.objection-fee.settled.v1',
        producer: 'parikshahub_payments_svc',
        aggregateId: cand2,
        aggregateVersion: 1,
        correlationId: 'pay-obj-late',
        clock,
        payload: {
          paymentAttemptId: '01950000-0000-7000-8000-00000000f002',
          examCycleId: CYCLE_ID,
          applicantId: cand2,
          totalAmountPaise: 25_000,
          settledAt: lateAt,
          lines: [
            {
              objectionFeeLineId: '01950000-0000-7000-8000-000000001003',
              shiftId: 'SHIFT_1',
              questionNo: 6,
              claimedAnswer: 'A'
            }
          ]
        }
      })
    );

    // Grouped review view for experts
    const grpRes = await request(app).get('/objections/grouped').query({ examCycleId: CYCLE_ID });
    expect(grpRes.status).toBe(200);
    expect(grpRes.body.groups).toHaveLength(2); // Q5 (OPEN: 2) + Q6 (late REJECTED: 1)
    const q5Grp = (
      grpRes.body.groups as Array<{
        questionNo: number;
        totalCount: number;
        openCount: number;
        countsByAnswer: Record<string, number>;
      }>
    ).find((g) => g.questionNo === 5);
    expect(q5Grp?.totalCount).toBe(2);
    expect(q5Grp?.openCount).toBe(2);
    expect(q5Grp?.countsByAnswer).toMatchObject({ A: 0, B: 1, C: 0, D: 1 });

    // Decide Q5 upholding accepted ['B'] -> B upheld, D rejected
    const decRes = await request(app)
      .post('/objections/decide-question')
      .set('x-principal-id', 'expert-2')
      .send({
        examCycleId: CYCLE_ID,
        shiftId: 'SHIFT_1',
        questionNo: 5,
        mode: 'UPHOLD_ACCEPTED',
        newAccepted: ['B']
      });
    expect(decRes.status).toBe(200);
    expect(decRes.body).toEqual({ upheld: 1, rejected: 1 });

    // Candidate views own objections + published keys
    const cand1Res = await request(app)
      .get('/objections/me')
      .set('x-principal-id', cand1)
      .query({ examCycleId: CYCLE_ID });
    expect(cand1Res.status).toBe(200);
    expect(cand1Res.body.objections.map((o: { status: string }) => o.status).sort()).toEqual([
      'REJECTED',
      'UPHELD'
    ]);

    const cand2Res = await request(app)
      .get('/objections/me')
      .set('x-principal-id', cand2)
      .query({ examCycleId: CYCLE_ID });
    expect(cand2Res.body.objections[0]).toMatchObject({
      status: 'REJECTED',
      lateSubmitted: true
    });

    const pubListRes = await request(app).get(`/answerkeys/cycle/${CYCLE_ID}`);
    expect(pubListRes.status).toBe(200);
    expect(pubListRes.body.keySets).toHaveLength(1);

    // Finalise v2 -> blocks normal draft creation, requires chairman for post-final correction
    const papersFin = make3ShiftPapers(22);
    papersFin[0]!.items[4]!.accepted = ['B'];
    const finDraft = svc.createDraftKeySet({
      examCycleId: CYCLE_ID,
      kind: 'FINAL',
      papers: papersFin
    });
    svc.finaliseKeySet(finDraft.id, 'fin-corr');

    const nonChairman = await request(app)
      .post('/answerkeys/post-final')
      .set('x-principal-role', 'subject_expert')
      .set('x-principal-id', 'expert-1')
      .send({
        examCycleId: CYCLE_ID,
        papers: papersFin,
        reason: 'Attempted unauthorized change'
      });
    expect(nonChairman.status).toBe(403);

    const chairmanPost = await request(app)
      .post('/answerkeys/post-final')
      .set('x-principal-role', 'chairman')
      .set('x-principal-id', 'chairman-01')
      .send({
        examCycleId: CYCLE_ID,
        papers: papersFin,
        reason: 'High Court directive corrigendum'
      });
    expect(chairmanPost.status).toBe(201);
    expect(chairmanPost.body.postFinalChairmanId).toBe('chairman-01');

    const invRes = await request(app).get('/internal/invariants');
    expect(invRes.status).toBe(200);
    expect(invRes.body.ok).toBe(true);
  });

  it('KEY-11 (SC-09): processes 12,000 paid objections, upholding matching/dropped once and rejecting others with zero duplicate events', () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const svc = new AnswerKeyService({ clock });
    const papers = make3ShiftPapers(99);
    // Q1 accepted = ['B'], Q2 DROPPED, Q3 accepted = ['C']
    papers[0]!.items[0]!.accepted = ['B'];
    papers[0]!.items[1]!.status = 'DROPPED';
    papers[0]!.items[1]!.accepted = [];
    papers[0]!.items[2]!.accepted = ['C'];

    const ks = svc.createDraftKeySet({ examCycleId: CYCLE_ID, kind: 'FINAL', papers });
    svc.finaliseKeySet(ks.id, 'sc09-fin');

    const answers: Array<'A' | 'B' | 'C' | 'D'> = ['A', 'B', 'C', 'D'];
    for (let i = 0; i < 12_000; i += 1) {
      const hex = i.toString(16).padStart(12, '0');
      const lineId = `01950000-0000-7000-9000-${hex}`;
      const appId = `01950000-0000-7000-8000-${hex}`;
      const qNo = (i % 3) + 1; // 4000 on Q1, 4000 on Q2 (DROPPED -> all upheld!), 4000 on Q3
      const claimed = answers[i % 4]!;
      svc.registerPaidObjection(
        {
          objectionFeeLineId: lineId,
          applicantId: appId,
          examCycleId: CYCLE_ID,
          shiftId: 'SHIFT_1',
          questionNo: qNo,
          claimedAnswer: claimed
        },
        'sc09-reg'
      );
    }

    const res1 = svc.decideObjectionsAgainstKeySet(ks.id, 'sc09-dec');
    // Expected upheld: Q1: 1000 ('B'), Q2: 4000 (DROPPED), Q3: 1000 ('C') -> 6,000 upheld, 6,000 rejected
    expect(res1).toEqual({ upheld: 6_000, rejected: 6_000 });

    const decidedEvents = svc
      .getEmittedEvents()
      .filter((e) => e.type === 'answerkey.objection.decided.v1');
    expect(decidedEvents).toHaveLength(12_000);
    const upheldEvs = decidedEvents.filter((e) => e.payload['outcome'] === 'UPHELD');
    const rejectedEvs = decidedEvents.filter((e) => e.payload['outcome'] === 'REJECTED');
    expect(upheldEvs).toHaveLength(6_000);
    expect(rejectedEvs).toHaveLength(6_000);

    // Distinct objectionFeeLineIds -> every upheld objection emitted exactly once
    const uniqueLines = new Set(decidedEvents.map((e) => e.payload['objectionFeeLineId']));
    expect(uniqueLines.size).toBe(12_000);

    // Re-running must be a strict no-op (0 additional refunds/decisions)
    const res2 = svc.decideObjectionsAgainstKeySet(ks.id, 'sc09-dec-again');
    expect(res2).toEqual({ upheld: 0, rejected: 0 });
    expect(
      svc.getEmittedEvents().filter((e) => e.type === 'answerkey.objection.decided.v1')
    ).toHaveLength(12_000);
  });
});
