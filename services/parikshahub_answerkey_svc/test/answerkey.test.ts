import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { buildKeyItems, createSeededRng } from '@parikshahub/testkit';
import { AnswerKeyService, type KeySetPaper } from '../src/service.js';

function make3ShiftPapers(seed: number): KeySetPaper[] {
  const rng = createSeededRng(seed);
  return [
    { shiftId: 'SHIFT_1', items: buildKeyItems(rng, 150) },
    { shiftId: 'SHIFT_2', items: buildKeyItems(rng, 150) },
    { shiftId: 'SHIFT_3', items: buildKeyItems(rng, 150) }
  ];
}

describe('parikshahub_answerkey_svc (KEY-02, KEY-12, SC-10)', () => {
  it('KEY-12: revision changes 3 answers and drops 1 with exact diff manifest and immutable v1', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const svc = new AnswerKeyService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    const papersV1 = make3ShiftPapers(77);
    const draft1 = svc.createDraftKeySet({
      examCycleId,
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
      examCycleId,
      kind: 'REVISED',
      papers: papersV2
    });
    const pub2 = svc.finaliseKeySet(draft2.id, 'corr-2');

    expect(pub2.version).toBe(2);
    expect(pub2.diffFromVersion).toBe(1);
    expect(pub2.changedQuestions).toHaveLength(4);
    expect(pub2.changedQuestions.filter((d) => d.newStatus === 'DROPPED')).toHaveLength(1);
    expect(svc.checkInvariants().ok).toBe(true);
  });

  it('decides objections using D-12 (upheld if claimed in accepted set or dropped)', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const svc = new AnswerKeyService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';
    const papers = make3ShiftPapers(10);
    papers[0]!.items[0]!.accepted = ['B'];
    papers[0]!.items[1]!.status = 'DROPPED';
    papers[0]!.items[1]!.accepted = [];

    const ks = svc.createDraftKeySet({ examCycleId, kind: 'FINAL', papers });
    svc.finaliseKeySet(ks.id, 'corr-k');

    svc.registerPaidObjection({
      objectionFeeLineId: '01950000-0000-7000-8000-000000000901',
      applicantId: '01950000-0000-7000-8000-000000000101',
      examCycleId,
      shiftId: 'SHIFT_1',
      questionNo: 1,
      claimedAnswer: 'B'
    });
    svc.registerPaidObjection({
      objectionFeeLineId: '01950000-0000-7000-8000-000000000902',
      applicantId: '01950000-0000-7000-8000-000000000102',
      examCycleId,
      shiftId: 'SHIFT_1',
      questionNo: 2,
      claimedAnswer: 'C' // dropped -> upheld!
    });
    svc.registerPaidObjection({
      objectionFeeLineId: '01950000-0000-7000-8000-000000000903',
      applicantId: '01950000-0000-7000-8000-000000000103',
      examCycleId,
      shiftId: 'SHIFT_1',
      questionNo: 1,
      claimedAnswer: 'A' // wrong -> rejected!
    });

    const outcome = svc.decideObjectionsAgainstKeySet(ks.id, 'corr-dec');
    expect(outcome).toEqual({ upheld: 2, rejected: 1 });
  });
});
