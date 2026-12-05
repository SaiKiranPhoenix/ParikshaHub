import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { buildAnswers, buildKeyItems, createSeededRng } from '@parikshahub/testkit';
import { AnswerKeyService, type KeySetPaper } from '@parikshahub/parikshahub_answerkey_svc/service';
import { ScoringService } from '../src/service.js';

describe('parikshahub_scoring_svc (SC-10, SC-11, INV-05)', () => {
  it('SC-10 & SC-11: rescores all sheets on revised key (3 changed, 1 dropped) surviving chunk worker crash, with exact provenance & diffs', () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const keySvc = new AnswerKeyService({ clock });
    const scoring = new ScoringService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    const rng = createSeededRng(42);
    const p1: KeySetPaper = { shiftId: 'SHIFT_1', items: buildKeyItems(rng, 150) };
    const p2: KeySetPaper = { shiftId: 'SHIFT_2', items: buildKeyItems(rng, 150) };
    const p3: KeySetPaper = { shiftId: 'SHIFT_3', items: buildKeyItems(rng, 150) };

    const d1 = keySvc.createDraftKeySet({
      examCycleId,
      kind: 'PROVISIONAL',
      papers: [p1, p2, p3]
    });
    const pub1 = keySvc.publishKeySet(d1.id, 'c1');
    scoring.upsertReplicatedKeySet({
      keySetId: pub1.id,
      examCycleId,
      version: pub1.version,
      kind: pub1.kind,
      contentHash: pub1.contentHash,
      papers: pub1.papers
    });

    // Ingest 6 sheets in SHIFT_1
    const candAnswers = buildAnswers(createSeededRng(99), 150);
    // Force Q1=v1_accepted, Q4=null (blank, will get +4 when dropped!)
    candAnswers[0] = p1.items[0]!.accepted[0]!;
    candAnswers[3] = null;

    const applicantIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const appId = `01950000-0000-7000-8000-${String(100 + i).padStart(12, '0')}`;
      applicantIds.push(appId);
      scoring.ingestSheetAnswers(
        {
          eventId: `01950000-0000-7000-8000-${String(200 + i).padStart(12, '0')}`,
          sheetId: `01950000-0000-7000-8000-${String(300 + i).padStart(12, '0')}`,
          examCycleId,
          applicantId: appId,
          rollNo: `SSRB2600000${String(i)}`,
          shiftId: 'SHIFT_1',
          objectKey: `sheets/s${String(i)}.png`,
          sheetSha256: String(i).repeat(64).slice(0, 64),
          answersVersion: 1,
          answers: candAnswers
        },
        'corr-score'
      );
    }

    const v1Score = scoring.getScoresForCycleAndKey(examCycleId, 1)[0]!;
    expect(v1Score.keySetVersion).toBe(1);

    // Publish v2: change 3 answers (Q1, Q2, Q3) and drop Q4
    const p1v2: KeySetPaper = {
      shiftId: 'SHIFT_1',
      items: p1.items.map((it) => ({ ...it, accepted: [...it.accepted] }))
    };
    p1v2.items[0]!.accepted = [p1v2.items[0]!.accepted[0] === 'A' ? 'B' : 'A'];
    p1v2.items[1]!.accepted = [p1v2.items[1]!.accepted[0] === 'A' ? 'B' : 'A'];
    p1v2.items[2]!.accepted = [p1v2.items[2]!.accepted[0] === 'A' ? 'B' : 'A'];
    p1v2.items[3]!.status = 'DROPPED';
    p1v2.items[3]!.accepted = [];

    const d2 = keySvc.createDraftKeySet({
      examCycleId,
      kind: 'FINAL',
      papers: [p1v2, p2, p3]
    });
    const pub2 = keySvc.finaliseKeySet(d2.id, 'c2');
    scoring.upsertReplicatedKeySet({
      keySetId: pub2.id,
      examCycleId,
      version: pub2.version,
      kind: pub2.kind,
      contentHash: pub2.contentHash,
      papers: pub2.papers
    });

    // Rescore in chunks of 3; simulate crash in chunk 0 after 1 sheet, sweep expired lease, resume!
    const { run } = scoring.startRescoreRun(examCycleId, 2, 3);
    const c0 = scoring.claimNextRescoreChunk(run.id, 'worker-1', 10_000)!;
    const partial = scoring.processRescoreChunk(c0.id, 'worker-1', 'c-rescore', {
      crashAfterItems: 1
    });
    expect(partial.completed).toBe(false);

    clock.advanceBy(11_000);
    expect(scoring.sweepExpiredRescoreLeases(run.id)).toBe(1);

    let next = scoring.claimNextRescoreChunk(run.id, 'worker-2', 10_000);
    while (next) {
      scoring.processRescoreChunk(next.id, 'worker-2', 'c-rescore');
      next = scoring.claimNextRescoreChunk(run.id, 'worker-2', 10_000);
    }

    const finalRun = scoring.getRescoreRun(run.id);
    expect(finalRun.status).toBe('COMPLETED');
    expect(scoring.getScoresForCycleAndKey(examCycleId, 2)).toHaveLength(6);

    const prov = scoring.getProvenance(applicantIds[0]!);
    expect(prov.scores).toHaveLength(2);
    expect(prov.diffs).toHaveLength(1);
    expect(prov.diffs[0]?.questionChanges.some((q) => q.newOutcome === 'DROPPED_CREDIT')).toBe(true);
    expect(scoring.checkInvariants().ok).toBe(true);
  });
});
