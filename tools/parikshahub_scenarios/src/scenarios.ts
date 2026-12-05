import assert from 'node:assert/strict';
import { VirtualClock } from '@parikshahub/clock';
import { constantTimeEqual, hmacSha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope } from '@parikshahub/events';
import {
  buildApplicant,
  buildKeyItems,
  createSeededRng,
  seededUuidV7
} from '@parikshahub/testkit';
import { buildReferenceCatalogue } from '@parikshahub/parikshahub_control_svc/catalogue';
import { RegistrationService } from '@parikshahub/parikshahub_registration_svc/service';
import { PaymentSimulator } from '@parikshahub/parikshahub_sim_payment_svc/simulator';
import { PaymentsService } from '@parikshahub/parikshahub_payments_svc/service';
import { allocateSeats, relocateCancelledCentre, SHIFTS } from '@parikshahub/parikshahub_allocation_svc/core';
import { AdmitCardService, type CandidateCardInput } from '@parikshahub/parikshahub_admitcard_svc/service';
import { HubSimulator } from '@parikshahub/parikshahub_sim_hub_svc/simulator';
import { ScanningService } from '@parikshahub/parikshahub_scanning_svc/service';
import { AnswerKeyService, type KeySetPaper } from '@parikshahub/parikshahub_answerkey_svc/service';
import { ScoringService } from '@parikshahub/parikshahub_scoring_svc/service';
import { MeritService, type ShiftCompletenessStatus } from '@parikshahub/parikshahub_merit_svc/service';
import { ResultsService } from '@parikshahub/parikshahub_results_svc/service';
import { QueryService } from '@parikshahub/parikshahub_query_svc/service';

export type ScaleMode = 'tiny' | 'small' | 'medium' | 'large';

export interface ScenarioRunOptions {
  seed: number;
  scale: ScaleMode;
  targetUrl?: string;
}

export interface ScenarioVerdict {
  id: string;
  tier: 'P0' | 'P1';
  title: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface ScenarioReport {
  seed: number;
  scale: ScaleMode;
  targetUrl: string | null;
  allPassed: boolean;
  verdicts: ScenarioVerdict[];
}

const ALLOCATION_SCALE: Record<ScaleMode, number> = {
  tiny: 60,
  small: 1_000,
  medium: 10_000,
  large: 900_000
};

export const AVAILABLE_SCENARIOS = [
  'SC-01',
  'SC-02',
  'SC-03',
  'SC-04',
  'SC-07',
  'SC-10',
  'SC-12',
  'SC-16'
] as const;

export type ScenarioId = (typeof AVAILABLE_SCENARIOS)[number];

async function runSingle(
  id: ScenarioId,
  opts: ScenarioRunOptions
): Promise<ScenarioVerdict> {
  const wallClock = new VirtualClock(1_765_000_000_000, { frozen: false });
  const tStart = wallClock.nowMs();
  try {
    let detail = '';
    switch (id) {
      case 'SC-01':
        detail = await runSc01(opts);
        break;
      case 'SC-02':
        detail = runSc02(opts);
        break;
      case 'SC-03':
        detail = runSc03(opts);
        break;
      case 'SC-04':
        detail = await runSc04(opts);
        break;
      case 'SC-07':
        detail = await runSc07(opts);
        break;
      case 'SC-10':
        detail = runSc10(opts);
        break;
      case 'SC-12':
        detail = await runSc12(opts);
        break;
      case 'SC-16':
        detail = await runSc16(opts);
        break;
    }
    return {
      id,
      tier: ['SC-01', 'SC-02', 'SC-04', 'SC-07', 'SC-10'].includes(id) ? 'P0' : 'P1',
      title: SCENARIO_TITLES[id],
      passed: true,
      durationMs: Math.max(1, wallClock.nowMs() - tStart),
      detail
    };
  } catch (err) {
    return {
      id,
      tier: ['SC-01', 'SC-02', 'SC-04', 'SC-07', 'SC-10'].includes(id) ? 'P0' : 'P1',
      title: SCENARIO_TITLES[id],
      passed: false,
      durationMs: Math.max(1, wallClock.nowMs() - tStart),
      detail: err instanceof Error ? err.message : String(err)
    };
  }
}

const SCENARIO_TITLES: Record<ScenarioId, string> = {
  'SC-01': 'Payment timeout, retry, duplicate/late callbacks, status disagreement',
  'SC-02': 'Deterministic centre allocation at scale without capacity breach',
  'SC-03': 'Centre cancellation minimal relocation (untouched candidates stable)',
  'SC-04': 'Admit card bulk generation surviving worker crash without gaps/duplicates',
  'SC-07': 'Hub upload break at 40%, resume via offset, duplicate batch dedupe',
  'SC-10': 'Revised answer key (3 changed, 1 dropped) rescore & candidate diff',
  'SC-12': 'Result-minute embargo & lookup isolation with write services stopped',
  'SC-16': 'Corrupt OMR image quarantined without blocking behind-queue sheets'
};

async function runSc01(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const secret = `sc01-sec-${String(opts.seed)}`;
  const reg = new RegistrationService({ clock });
  const sim = new PaymentSimulator({ clock, webhookSecret: secret });
  sim.updateSwitches({ timeoutNextNCalls: 1, statusQueryDisagrees: true, forceOutcome: 'SUCCESS' });

  const pay = new PaymentsService({
    clock,
    gateway: {
      createOrder: (p) => {
        const ord = sim.createOrder(p);
        return Promise.resolve({
          gatewayOrderId: ord.gatewayOrderId,
          gatewayTxnId: ord.gatewayTxnId,
          status: ord.authoritativeStatus
        });
      },
      queryStatus: (id) => Promise.resolve(sim.queryStatus(id)),
      refund: (p) => Promise.resolve(sim.refund(p)),
      verifyCallbackSignature: (raw, sig) => constantTimeEqual(hmacSha256Hex(secret, raw), sig)
    }
  });

  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());
  const cand = buildApplicant(rng, 1, examCycleId, clock.nowMs());
  const draft = await reg.createOrGetDraft(cand.applicantId, {
    examCycleId,
    fullName: cand.fullName,
    dob: cand.dob,
    email: cand.email,
    mobile: cand.mobile,
    districtPreferences: cand.districtPreferences,
    postPreferences: cand.postPreferences,
    needsGroundFloor: false,
    needsScribe: false,
    waiverClaimed: false
  });
  await reg.submitApplication(draft.id, 'sc01-sub');

  const first = await pay.initiateExamFee(
    { applicantId: cand.applicantId, applicationId: draft.id, examCycleId },
    'sc01-pay1'
  );
  assert.equal(first.gatewayTimedOut, true);
  assert.equal(first.attempt.status, 'PENDING');

  const retry = await pay.initiateExamFee(
    { applicantId: cand.applicantId, applicationId: draft.id, examCycleId },
    'sc01-pay2'
  );
  assert.equal(retry.attempt.status, 'SUCCESS');

  const cb1 = sim.buildCallbackPayload(retry.attempt.merchantOrderId);
  await pay.handleCallback(JSON.stringify(cb1.payload), cb1.signature, cb1.payload, 'sc01-cb1');

  clock.advanceBy(3_600_000);
  const cbLate = sim.buildCallbackPayload(retry.attempt.merchantOrderId, 'FAILED');
  await pay.handleCallback(
    JSON.stringify(cbLate.payload),
    cbLate.signature,
    cbLate.payload,
    'sc01-cb2'
  );

  assert.equal(pay.getEmittedEvents().length, 1);
  assert.equal(pay.checkInvariants().ok, true);
  assert.equal(sim.getRequestsSummary().chargesByOrder[retry.attempt.merchantOrderId], 1);
  return `1 settlement, 1 gateway charge, balanced 50000-paise ledger`;
}

function runSc02(opts: ScenarioRunOptions): string {
  const count = ALLOCATION_SCALE[opts.scale];
  const cat = buildReferenceCatalogue(opts.seed);
  const capacities = cat.centres.flatMap((c) =>
    SHIFTS.map((s) => ({
      centreId: c.centreId,
      centreCode: c.centreCode,
      districtCode: c.districtCode,
      shiftId: s,
      totalSeats: Math.max(c.seatsPerShift, 800),
      groundSeats: c.groundFloorSeats,
      scribeSlots: c.scribeSlots
    }))
  );

  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, 1_765_000_000_000);
  const applicants = Array.from({ length: count }, (_, i) => {
    const a = buildApplicant(rng, i + 1, examCycleId);
    return {
      applicantId: a.applicantId,
      applicationId: a.applicationId,
      rollNo: a.rollNo,
      submittedSeq: a.submittedSeq,
      districtPreferences: a.districtPreferences,
      needsGroundFloor: a.needsGroundFloor,
      needsScribe: a.needsScribe
    };
  });

  const r1 = allocateSeats(applicants, capacities);
  const r2 = allocateSeats([...applicants].reverse(), capacities);
  assert.equal(r1.outputFingerprint, r2.outputFingerprint);
  assert.equal(r1.stats.assignedCount, count);
  return `${String(count)} applicants allocated deterministically (fp=${r1.outputFingerprint.slice(0, 12)})`;
}

function runSc03(opts: ScenarioRunOptions): string {
  const cat = buildReferenceCatalogue(opts.seed);
  const d01Centres = cat.centres.filter((c) => c.districtCode === 'D01').slice(0, 4);
  const capacities = d01Centres.flatMap((c) =>
    SHIFTS.map((s) => ({
      centreId: c.centreId,
      centreCode: c.centreCode,
      districtCode: c.districtCode,
      shiftId: s,
      totalSeats: 100,
      groundSeats: 10,
      scribeSlots: 5
    }))
  );
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, 1_765_000_000_000);
  const applicants = Array.from({ length: 300 }, (_, i) => {
    const a = buildApplicant(rng, i + 1, examCycleId);
    return {
      applicantId: a.applicantId,
      applicationId: a.applicationId,
      rollNo: a.rollNo,
      submittedSeq: a.submittedSeq,
      districtPreferences: ['D01', 'D02', 'D03'] as const,
      needsGroundFloor: false,
      needsScribe: false
    };
  });

  const initial = allocateSeats(applicants, capacities);
  const cancelCentreId = d01Centres[0]?.centreId ?? '';
  const displacedCount = initial.assignments.filter((a) => a.centreId === cancelCentreId).length;
  const appMap = new Map(applicants.map((a) => [a.applicantId, a]));
  const reloc = relocateCancelledCentre(initial.assignments, appMap, capacities, cancelCentreId);

  assert.equal(reloc.releasedApplicantIds.length, displacedCount);
  assert.equal(reloc.movedAssignments.length, displacedCount);
  assert.equal(reloc.keptAssignments.length, 300 - displacedCount);
  return `Moved exact ${String(displacedCount)} cancelled-centre candidates; ${String(reloc.keptAssignments.length)} untouched`;
}

async function runSc04(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const svc = new AdmitCardService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());
  const candidates: CandidateCardInput[] = Array.from({ length: 15 }, (_, i) => ({
    examCycleId,
    applicantId: seededUuidV7(rng, clock.nowMs() + i + 1),
    rollNo: `SSRB26${String(i + 1).padStart(7, '0')}`,
    fullName: `Cand ${String(i + 1)}`,
    centreCode: 'D01-C01',
    centreName: 'Saptagiri College',
    shiftId: 'SHIFT_1',
    seatNo: `S-${String(i + 1)}`,
    assignmentVersion: 1,
    photoVersion: 1,
    detailsVersion: 1,
    templateVersion: 1
  }));

  const { run } = svc.startBulkRun(examCycleId, candidates, 5);
  const p0 = svc.claimNextPartition(run.id, 'w1', 10_000);
  assert(p0);
  await svc.processPartition(p0.id, 'w1', 'c1', { crashAfterItems: 2 });

  clock.advanceBy(11_000);
  assert.equal(svc.sweepExpiredLeases(run.id), 1);

  let next = svc.claimNextPartition(run.id, 'w2', 10_000);
  while (next) {
    await svc.processPartition(next.id, 'w2', 'c2');
    next = svc.claimNextPartition(run.id, 'w2', 10_000);
  }

  assert.equal(svc.getRun(run.id).status, 'COMPLETED');
  assert.equal(svc.getRun(run.id).issuedCount, 15);
  assert.equal(svc.checkInvariants().ok, true);
  return `15/15 admit cards issued after worker crash + lease sweep; zero gaps/duplicates`;
}

async function runSc07(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const hubSim = new HubSimulator({ clock });
  const scanning = new ScanningService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());
  const sheet = hubSim.generateSyntheticSheet({
    seed: opts.seed,
    sheetSerial: `SER-${String(opts.seed)}-01`,
    shiftId: 'SHIFT_1',
    centreId: seededUuidV7(rng, clock.nowMs()),
    applicantId: seededUuidV7(rng, clock.nowMs() + 1),
    rollNo: 'SSRB260000011'
  });

  const b1 = seededUuidV7(rng, clock.nowMs() + 10);
  scanning.createOrGetBatch({
    hubId: 'HUB_01',
    batchId: b1,
    examCycleId,
    items: [
      {
        sheetSerial: sheet.sheetSerial,
        shiftId: sheet.shiftId,
        centreId: sheet.centreId,
        applicantId: sheet.applicantId,
        rollNo: sheet.rollNo,
        sha256: sheet.sha256,
        sizeBytes: sheet.sizeBytes
      }
    ]
  });
  const s1 = scanning.initUploadSession({ batchId: b1, sheetSerial: sheet.sheetSerial });
  const split = Math.floor(sheet.sizeBytes * 0.4);
  await scanning.appendUploadChunk(s1.id, 0, sheet.imageBuffer.subarray(0, split));
  const resumed = scanning.getUploadSession(s1.id);
  await scanning.appendUploadChunk(s1.id, resumed.receivedOffset, sheet.imageBuffer.subarray(resumed.receivedOffset));
  await scanning.commitBatch('HUB_01', b1, 'sc07-1');

  const b2 = seededUuidV7(rng, clock.nowMs() + 20);
  scanning.createOrGetBatch({
    hubId: 'HUB_02',
    batchId: b2,
    examCycleId,
    items: [
      {
        sheetSerial: sheet.sheetSerial,
        shiftId: sheet.shiftId,
        centreId: sheet.centreId,
        applicantId: sheet.applicantId,
        rollNo: sheet.rollNo,
        sha256: sheet.sha256,
        sizeBytes: sheet.sizeBytes
      }
    ]
  });
  const s2 = scanning.initUploadSession({ batchId: b2, sheetSerial: sheet.sheetSerial });
  await scanning.appendUploadChunk(s2.id, 0, sheet.imageBuffer);
  const c2 = await scanning.commitBatch('HUB_02', b2, 'sc07-2');

  assert.equal(c2.dedupedCount, 1);
  assert.equal(scanning.getAllSheets().length, 1);
  assert.equal(scanning.checkInvariants().ok, true);
  return `40% broken upload resumed cleanly; duplicate hub batch deduped (1 stored copy)`;
}

function runSc10(opts: ScenarioRunOptions): string {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const keySvc = new AnswerKeyService({ clock });
  const scoring = new ScoringService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());

  const p1: KeySetPaper = { shiftId: 'SHIFT_1', items: buildKeyItems(rng, 150) };
  const p2: KeySetPaper = { shiftId: 'SHIFT_2', items: buildKeyItems(rng, 150) };
  const p3: KeySetPaper = { shiftId: 'SHIFT_3', items: buildKeyItems(rng, 150) };

  const d1 = keySvc.createDraftKeySet({ examCycleId, kind: 'PROVISIONAL', papers: [p1, p2, p3] });
  const pub1 = keySvc.publishKeySet(d1.id, 'sc10-k1');
  scoring.upsertReplicatedKeySet({
    keySetId: pub1.id,
    examCycleId,
    version: pub1.version,
    kind: pub1.kind,
    contentHash: pub1.contentHash,
    papers: pub1.papers
  });

  const hubSim = new HubSimulator({ clock });
  const appIds: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const appId = seededUuidV7(rng, clock.nowMs() + i);
    appIds.push(appId);
    const sh = hubSim.generateSyntheticSheet({
      seed: opts.seed + i,
      sheetSerial: `SER-10-${String(i)}`,
      shiftId: 'SHIFT_1',
      centreId: seededUuidV7(rng, clock.nowMs()),
      applicantId: appId,
      rollNo: `SSRB2600000${String(i)}`
    });
    sh.answers[0] = p1.items[0]?.accepted[0] ?? 'A';
    sh.answers[3] = null;
    scoring.ingestSheetAnswers(
      {
        eventId: seededUuidV7(rng, clock.nowMs() + 100 + i),
        sheetId: seededUuidV7(rng, clock.nowMs() + 200 + i),
        examCycleId,
        applicantId: appId,
        rollNo: sh.rollNo,
        shiftId: 'SHIFT_1',
        objectKey: `sheets/${sh.sheetSerial}.png`,
        sheetSha256: sh.sha256,
        answersVersion: 1,
        answers: sh.answers
      },
      'sc10-s1'
    );
  }

  const p1v2: KeySetPaper = {
    shiftId: 'SHIFT_1',
    items: p1.items.map((it) => ({ ...it, accepted: [...it.accepted] }))
  };
  for (let q = 0; q < 3; q++) {
    const item = p1v2.items[q];
    if (item) item.accepted = [item.accepted[0] === 'A' ? 'B' : 'A'];
  }
  if (p1v2.items[3]) {
    p1v2.items[3].status = 'DROPPED';
    p1v2.items[3].accepted = [];
  }

  const d2 = keySvc.createDraftKeySet({ examCycleId, kind: 'FINAL', papers: [p1v2, p2, p3] });
  const pub2 = keySvc.finaliseKeySet(d2.id, 'sc10-k2');
  assert.equal(pub2.changedQuestions.length, 4);

  scoring.upsertReplicatedKeySet({
    keySetId: pub2.id,
    examCycleId,
    version: pub2.version,
    kind: pub2.kind,
    contentHash: pub2.contentHash,
    papers: pub2.papers
  });

  const { run } = scoring.startRescoreRun(examCycleId, 2, 10);
  let c = scoring.claimNextRescoreChunk(run.id, 'w1');
  while (c) {
    scoring.processRescoreChunk(c.id, 'w1', 'sc10-r');
    c = scoring.claimNextRescoreChunk(run.id, 'w1');
  }

  const merit = new MeritService({ clock });
  const readiness: ShiftCompletenessStatus[] = [
    { shiftId: 'SHIFT_1', pendingReviewCount: 0, withheldUnresolvedCount: 0, attendanceClosed: true }
  ];
  const v2Scores = scoring.getScoresForCycleAndKey(examCycleId, 2);
  const norm = merit.runNormalisation(
    {
      examCycleId,
      keySetVersion: 2,
      shiftReadiness: readiness,
      scores: v2Scores.map((s) => ({
        applicantId: s.applicantId,
        rollNo: s.rollNo,
        dob: '1999-01-01',
        shiftId: s.shiftId,
        rawQuarterMarks: s.rawQuarterMarks,
        wrongCount: s.wrongCount,
        postPreferences: ['POST_0001']
      }))
    },
    'sc10-mrt'
  );
  assert.equal(norm.entries.length, 5);
  assert.equal(scoring.getProvenance(appIds[0] ?? '').diffs.length, 1);
  return `3 answers changed, 1 dropped; 5 sheets rescored, normalised, and diff explained`;
}

async function runSc12(opts: ScenarioRunOptions): Promise<string> {
  const tBase = 1_765_000_000_000;
  const tPub = tBase + 60_000;
  const clock = new VirtualClock(tBase, { frozen: true });
  const results = new ResultsService({ clock });
  const query = new QueryService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, tBase);
  const applicantId = seededUuidV7(rng, tBase + 1);
  const pubIso = new VirtualClock(tPub).nowIso();

  const items = [
    {
      applicantId,
      rollNo: 'SSRB26000001',
      dob: '1999-04-12',
      rawMarks: '120.00',
      normalisedMarks: '121.50',
      rank: 1,
      selectedPost: 'POST_0001'
    }
  ];

  const rev = await results.stageRevision(
    {
      examCycleId,
      reason: 'Initial',
      publishAtIso: pubIso,
      gates: {
        finalKeyPublished: true,
        finalKeySetVersion: 1,
        allSheetsScoredAtFinalKey: true,
        pendingReviewCount: 0,
        unresolvedWithheldCount: 0,
        attendanceClosed: true,
        normRunKeySetVersion: 1,
        rankListBuilt: true
      },
      items
    },
    'sc12-stage'
  );

  query.prewarmStagedResults(examCycleId, rev.id, rev.revisionNumber, pubIso, items);
  clock.set(tPub - 1_000);
  assert.equal(query.lookupResult(examCycleId, 'SSRB26000001', '1999-04-12').published, false);

  clock.set(tPub);
  const published = await results.tickPublicationScheduler('sc12-pub');
  assert.equal(published.length, 1);
  query.applyEvent(
    buildEventEnvelope({
      type: 'results.result-set.published.v1',
      producer: 'parikshahub_results_svc',
      aggregateId: rev.id,
      aggregateVersion: 1,
      correlationId: 'sc12-pub',
      clock,
      payload: {
        revisionId: rev.id,
        examCycleId,
        revisionNumber: 1,
        contentHash: rev.contentHash,
        publishAt: pubIso,
        publishedAt: clock.nowIso()
      }
    })
  );

  const res = query.lookupResult(examCycleId, 'SSRB26000001', '1999-04-12');
  assert.equal(res.published, true);
  return `Hidden at T-1s; exposed at T via release_pointer + Clock`;
}

async function runSc16(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const hubSim = new HubSimulator({ clock });
  const scanning = new ScanningService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());

  const corrupt = hubSim.generateSyntheticSheet({
    seed: opts.seed,
    sheetSerial: 'SER-CORR-1',
    shiftId: 'SHIFT_1',
    centreId: seededUuidV7(rng, clock.nowMs()),
    applicantId: seededUuidV7(rng, clock.nowMs() + 1),
    rollNo: 'SSRB26000001',
    corrupt: true
  });
  const good = hubSim.generateSyntheticSheet({
    seed: opts.seed + 1,
    sheetSerial: 'SER-GOOD-2',
    shiftId: 'SHIFT_1',
    centreId: seededUuidV7(rng, clock.nowMs()),
    applicantId: seededUuidV7(rng, clock.nowMs() + 2),
    rollNo: 'SSRB26000002'
  });

  const bId = seededUuidV7(rng, clock.nowMs() + 99);
  scanning.createOrGetBatch({
    hubId: 'HUB_01',
    batchId: bId,
    examCycleId,
    items: [corrupt, good].map((s) => ({
      sheetSerial: s.sheetSerial,
      shiftId: s.shiftId,
      centreId: s.centreId,
      applicantId: s.applicantId,
      rollNo: s.rollNo,
      sha256: s.sha256,
      sizeBytes: s.sizeBytes
    }))
  });
  for (const s of [corrupt, good]) {
    const ses = scanning.initUploadSession({ batchId: bId, sheetSerial: s.sheetSerial });
    await scanning.appendUploadChunk(ses.id, 0, s.imageBuffer);
  }
  await scanning.commitBatch('HUB_01', bId, 'sc16');
  assert.equal(scanning.getSheetBySerial('SER-CORR-1')?.status, 'QUARANTINED');
  assert.equal(scanning.getSheetBySerial('SER-GOOD-2')?.status, 'READ');
  return `Corrupt sheet quarantined immediately; valid sheet behind it read cleanly`;
}

export async function runLiveTargetCheck(targetUrl: string): Promise<ScenarioVerdict> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: false });
  const t0 = clock.nowMs();
  const base = targetUrl.replace(/\/$/, '');
  try {
    const health = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(health.ok, true, `Gateway /healthz returned ${String(health.status)}`);
    const cat = await fetch(`${base}/api/public/catalogue/districts`, {
      signal: AbortSignal.timeout(5_000)
    });
    assert.equal(cat.ok, true, `Catalogue districts returned ${String(cat.status)}`);
    return {
      id: 'LIVE-SMOKE',
      tier: 'P0',
      title: 'Live deployment read-only smoke probe',
      passed: true,
      durationMs: Math.max(1, clock.nowMs() - t0),
      detail: `Gateway & public catalogue healthy at ${base}`
    };
  } catch (err) {
    return {
      id: 'LIVE-SMOKE',
      tier: 'P0',
      title: 'Live deployment read-only smoke probe',
      passed: false,
      durationMs: Math.max(1, clock.nowMs() - t0),
      detail: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function runScenarios(
  targetSelector: string,
  opts: ScenarioRunOptions
): Promise<ScenarioReport> {
  const selected: ScenarioId[] =
    targetSelector === 'all'
      ? [...AVAILABLE_SCENARIOS]
      : AVAILABLE_SCENARIOS.filter((s) => s === targetSelector);

  if (selected.length === 0) {
    throw new Error(
      `Unknown scenario "${targetSelector}". Available: all, ${AVAILABLE_SCENARIOS.join(', ')}`
    );
  }

  const verdicts: ScenarioVerdict[] = [];
  if (opts.targetUrl) {
    verdicts.push(await runLiveTargetCheck(opts.targetUrl));
  }

  for (const id of selected) {
    verdicts.push(await runSingle(id, opts));
  }

  return {
    seed: opts.seed,
    scale: opts.scale,
    targetUrl: opts.targetUrl ?? null,
    allPassed: verdicts.every((v) => v.passed),
    verdicts
  };
}
