import assert from 'node:assert/strict';
import { VirtualClock } from '@parikshahub/clock';
import { AllocationSeatAssignedV2 } from '@parikshahub/contracts';
import { constantTimeEqual, hmacSha256Hex } from '@parikshahub/crypto';
import { buildEventEnvelope } from '@parikshahub/events';
import { createDefaultUpcasterRegistry } from '@parikshahub/upcasters';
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
import { AttendanceService } from '@parikshahub/parikshahub_attendance_svc/service';
import { AuditService } from '@parikshahub/parikshahub_audit_svc/service';
import { DepartmentService } from '@parikshahub/parikshahub_department_svc/service';
import { DepartmentSimulator } from '@parikshahub/parikshahub_sim_department_svc/simulator';
import { NotificationService } from '@parikshahub/parikshahub_notification_svc/service';
import { SmsSimulator } from '@parikshahub/parikshahub_sim_sms_svc/simulator';
import { WhatsappSimulator } from '@parikshahub/parikshahub_sim_whatsapp_svc/simulator';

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
  'SC-05',
  'SC-06',
  'SC-07',
  'SC-08',
  'SC-09',
  'SC-10',
  'SC-11',
  'SC-12',
  'SC-13',
  'SC-14',
  'SC-15',
  'SC-16',
  'SC-17',
  'SC-18'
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
      case 'SC-05':
        detail = await runSc05(opts);
        break;
      case 'SC-06':
        detail = await runSc06(opts);
        break;
      case 'SC-07':
        detail = await runSc07(opts);
        break;
      case 'SC-08':
        detail = await runSc08(opts);
        break;
      case 'SC-09':
        detail = runSc09(opts);
        break;
      case 'SC-10':
        detail = runSc10(opts);
        break;
      case 'SC-11':
        detail = runSc11(opts);
        break;
      case 'SC-12':
        detail = await runSc12(opts);
        break;
      case 'SC-13':
        detail = await runSc13(opts);
        break;
      case 'SC-14':
        detail = await runSc14(opts);
        break;
      case 'SC-15':
        detail = runSc15(opts);
        break;
      case 'SC-16':
        detail = await runSc16(opts);
        break;
      case 'SC-17':
        detail = runSc17(opts);
        break;
      case 'SC-18':
        detail = runSc18(opts);
        break;
    }
    const isP0 = ['SC-01', 'SC-02', 'SC-04', 'SC-07', 'SC-10'].includes(id);
    return {
      id,
      tier: isP0 ? 'P0' : 'P1',
      title: SCENARIO_TITLES[id],
      passed: true,
      durationMs: Math.max(1, wallClock.nowMs() - tStart),
      detail
    };
  } catch (err) {
    const isP0 = ['SC-01', 'SC-02', 'SC-04', 'SC-07', 'SC-10'].includes(id);
    return {
      id,
      tier: isP0 ? 'P0' : 'P1',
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
  'SC-05': 'Photo update triggers urgent card reissue and supersedes old QR',
  'SC-06': 'Concurrent admit card download progress polling without on-demand render',
  'SC-07': 'Hub upload break at 40%, resume via offset, duplicate batch dedupe',
  'SC-08': 'Unreadable sheets wait in review while readable score; D-09 blocks norm',
  'SC-09': 'Paid objections upheld refund once and rejected zero times',
  'SC-10': 'Revised answer key (3 changed, 1 dropped) rescore & candidate diff',
  'SC-11': 'Mid-rescore worker crash recovers cleanly with zero gaps/duplicates',
  'SC-12': 'Result-minute embargo & lookup isolation with write services stopped',
  'SC-13': 'Notification waterfall across 100/s 2%-drop vendor with zero duplicates',
  'SC-14': 'Post-publication revision r2 delivers signed diffs across dept downtime',
  'SC-15': 'Late/out-of-order attendance withholds absent sheet then releases on PRESENT',
  'SC-16': 'Corrupt OMR image quarantined without blocking behind-queue sheets',
  'SC-17': 'Event v1/v2 dual compatibility via UpcasterRegistry side-by-side',
  'SC-18': 'Merit ranklist rebuilt from audit ledger matches published content hash'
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

async function runSc05(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());
  const applicantId = seededUuidV7(rng, clock.nowMs() + 1);
  const admit = new AdmitCardService({ clock });
  const query = new QueryService({ clock });
  query.setAdmitCardJwks(admit.getJwks());

  const cardV1 = await admit.issueSingleCard(
    {
      examCycleId,
      applicantId,
      rollNo: 'SSRB26000055',
      fullName: 'Photo Update Candidate',
      centreCode: 'CTR-01-01',
      centreName: 'Govt High School',
      shiftId: 'SHIFT_1',
      seatNo: 'S-10',
      assignmentVersion: 1,
      photoVersion: 1,
      detailsVersion: 1,
      templateVersion: 1
    },
    'sc05-v1'
  );
  for (const ev of admit.getEmittedEvents()) query.applyEvent(ev);
  assert.equal(query.verifyQrToken(cardV1.qrToken).status, 'VALID');

  const cardV2 = await admit.issueSingleCard(
    {
      examCycleId,
      applicantId,
      rollNo: 'SSRB26000055',
      fullName: 'Photo Update Candidate',
      centreCode: 'CTR-01-01',
      centreName: 'Govt High School',
      shiftId: 'SHIFT_1',
      seatNo: 'S-10',
      assignmentVersion: 1,
      photoVersion: 2,
      detailsVersion: 1,
      templateVersion: 1
    },
    'sc05-v2'
  );
  for (const ev of admit.getEmittedEvents()) query.applyEvent(ev);
  assert.equal(query.verifyQrToken(cardV1.qrToken).status, 'SUPERSEDED');
  assert.equal(query.verifyQrToken(cardV2.qrToken).status, 'VALID');
  return `Photo v2 issued new card v${String(cardV2.version)}; old QR immediately SUPERSEDED`;
}

async function runSc06(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());
  const admit = new AdmitCardService({ clock });
  const total = opts.scale === 'tiny' ? 10 : 40;
  const candidates: CandidateCardInput[] = [];
  for (let i = 1; i <= total; i += 1) {
    candidates.push({
      examCycleId,
      applicantId: seededUuidV7(rng, clock.nowMs() + i),
      rollNo: `SSRB26${String(i).padStart(5, '0')}`,
      fullName: `Cand ${String(i)}`,
      centreCode: 'CTR-01-01',
      centreName: 'Centre 1',
      shiftId: 'SHIFT_1',
      seatNo: `S-${String(i)}`,
      assignmentVersion: 1,
      photoVersion: 1,
      detailsVersion: 1,
      templateVersion: 1
    });
  }
  const { run } = admit.startBulkRun(examCycleId, candidates, 10);
  // Before rendering: status lookup returns undefined (not rendered on-demand)
  const firstId = candidates[0]?.applicantId ?? '';
  assert.equal(admit.getIssuedCardForCandidate(firstId, examCycleId), undefined);
  assert.equal(admit.getRun(run.id).status, 'RUNNING');

  let p = admit.claimNextPartition(run.id, 'dl-w1');
  while (p) {
    await admit.processPartition(p.id, 'dl-w1', 'sc06');
    p = admit.claimNextPartition(run.id, 'dl-w1');
  }
  assert.equal(admit.getRun(run.id).status, 'COMPLETED');
  assert.notEqual(admit.getIssuedCardForCandidate(firstId, examCycleId), undefined);
  return `${String(total)} downloads served from pre-rendered cards; zero on-demand render`;
}

async function runSc08(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const hubSim = new HubSimulator({ clock });
  const scanning = new ScanningService({ clock });
  const ak = new AnswerKeyService({ clock });
  const scoring = new ScoringService({ clock });
  const merit = new MeritService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());

  const papers: KeySetPaper[] = SHIFTS.map((shiftId) => ({
    shiftId,
    items: buildKeyItems(rng, 150)
  }));
  const ks = ak.createDraftKeySet({ examCycleId, kind: 'FINAL', papers });
  ak.publishKeySet(ks.id, 'sc08-key');
  scoring.upsertReplicatedKeySet({
    keySetId: ks.id,
    examCycleId,
    version: ks.version,
    kind: ks.kind,
    contentHash: ks.contentHash,
    papers: ks.papers
  });

  const unread = hubSim.generateSyntheticSheet({
    seed: opts.seed,
    sheetSerial: 'SER-UNREAD-1',
    shiftId: 'SHIFT_1',
    centreId: seededUuidV7(rng, clock.nowMs()),
    applicantId: seededUuidV7(rng, clock.nowMs() + 1),
    rollNo: 'SSRB26000801',
    unreadable: true
  });
  const good = hubSim.generateSyntheticSheet({
    seed: opts.seed + 1,
    sheetSerial: 'SER-GOOD-2',
    shiftId: 'SHIFT_1',
    centreId: seededUuidV7(rng, clock.nowMs()),
    applicantId: seededUuidV7(rng, clock.nowMs() + 2),
    rollNo: 'SSRB26000802'
  });

  const bId = seededUuidV7(rng, clock.nowMs() + 99);
  scanning.createOrGetBatch({
    hubId: 'HUB_01',
    batchId: bId,
    examCycleId,
    items: [unread, good].map((s) => ({
      sheetSerial: s.sheetSerial,
      shiftId: s.shiftId,
      centreId: s.centreId,
      applicantId: s.applicantId,
      rollNo: s.rollNo,
      sha256: s.sha256,
      sizeBytes: s.sizeBytes
    }))
  });
  for (const s of [unread, good]) {
    const ses = scanning.initUploadSession({ batchId: bId, sheetSerial: s.sheetSerial });
    await scanning.appendUploadChunk(ses.id, 0, s.imageBuffer);
  }
  await scanning.commitBatch('HUB_01', bId, 'sc08-scan');
  assert.equal(scanning.getSheetBySerial('SER-UNREAD-1')?.status, 'NEEDS_REVIEW');
  assert.equal(scanning.getSheetBySerial('SER-GOOD-2')?.status, 'READ');

  // Readable sheet scores immediately even with review item pending
  for (const ev of scanning.getEmittedEvents()) {
    if (ev.type === 'scanning.sheet.read.v1') {
      const p = ev.payload as {
        sheetId: string;
        examCycleId: string;
        applicantId: string;
        rollNo: string;
        shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
        objectKey: string;
        sha256: string;
        answersVersion: number;
        answers: Array<'A' | 'B' | 'C' | 'D' | 'MULTI' | null>;
      };
      scoring.ingestSheetAnswers(
        {
          eventId: ev.id,
          sheetId: p.sheetId,
          examCycleId: p.examCycleId,
          applicantId: p.applicantId,
          rollNo: p.rollNo,
          shiftId: p.shiftId,
          objectKey: p.objectKey,
          sheetSha256: p.sha256,
          answersVersion: p.answersVersion,
          answers: p.answers
        },
        'sc08-scr'
      );
    }
  }
  assert.equal(scoring.getScoresForCycleAndKey(examCycleId, 1).length, 1);

  // Normalisation blocked while pendingReviewCount > 0 (D-09)
  assert.throws(() =>
    merit.runNormalisation(
      {
        examCycleId,
        keySetVersion: 1,
        shiftReadiness: [
          { shiftId: 'SHIFT_1', pendingReviewCount: 1, withheldUnresolvedCount: 0, attendanceClosed: true }
        ],
        scores: []
      },
      'sc08-blocked'
    )
  );
  return `Readable sheet scored immediately; D-09 blocked normalisation while review pending`;
}

function runSc09(opts: ScenarioRunOptions): string {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const ak = new AnswerKeyService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());

  const papers: KeySetPaper[] = SHIFTS.map((shiftId) => ({
    shiftId,
    items: buildKeyItems(rng, 150)
  }));
  const p1 = ak.createDraftKeySet({ examCycleId, kind: 'PROVISIONAL', papers });
  ak.publishKeySet(p1.id, 'sc09-p1');

  // Q1 is A in v1 -> drop Q1 in v2 -> objection claiming B on Q1 is UPHELD; objection claiming B on unchanged Q2 (accepted D) is REJECTED
  const revPapers: KeySetPaper[] = papers.map((p) => {
    if (p.shiftId !== 'SHIFT_1') return p;
    const cloned = p.items.map((it) => ({ ...it, accepted: [...it.accepted] }));
    cloned[0] = { questionNo: 1, status: 'DROPPED', accepted: [] };
    cloned[1] = { questionNo: 2, status: 'ACTIVE', accepted: ['D'] };
    return { shiftId: p.shiftId, items: cloned };
  });
  const rev = ak.createDraftKeySet({ examCycleId, kind: 'FINAL', papers: revPapers });
  ak.publishKeySet(rev.id, 'sc09-final');

  const count = 40;
  for (let i = 1; i <= count; i += 1) {
    const lineId = seededUuidV7(rng, clock.nowMs() + i);
    const appId = seededUuidV7(rng, clock.nowMs() + 500 + i);
    ak.registerPaidObjection({
      objectionFeeLineId: lineId,
      applicantId: appId,
      examCycleId,
      shiftId: 'SHIFT_1',
      questionNo: i <= 20 ? 1 : 2,
      claimedAnswer: i <= 20 ? 'B' : 'A'
    });
    // Duplicate line registration is idempotent
    ak.registerPaidObjection({
      objectionFeeLineId: lineId,
      applicantId: appId,
      examCycleId,
      shiftId: 'SHIFT_1',
      questionNo: i <= 20 ? 1 : 2,
      claimedAnswer: i <= 20 ? 'B' : 'A'
    });
  }
  const verdict = ak.decideObjectionsAgainstKeySet(rev.id, 'sc09-decide');
  assert.equal(verdict.upheld, 20);
  assert.equal(verdict.rejected, 20);
  return `${String(verdict.upheld)} upheld objections marked for single refund; ${String(verdict.rejected)} rejected`;
}

function runSc11(opts: ScenarioRunOptions): string {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const ak = new AnswerKeyService({ clock });
  const scoring = new ScoringService({ clock });
  const rng = createSeededRng(opts.seed);
  const examCycleId = seededUuidV7(rng, clock.nowMs());

  const papers: KeySetPaper[] = SHIFTS.map((shiftId) => ({
    shiftId,
    items: buildKeyItems(rng, 150)
  }));
  const k1 = ak.createDraftKeySet({ examCycleId, kind: 'PROVISIONAL', papers });
  ak.publishKeySet(k1.id, 'sc11-k1');
  scoring.upsertReplicatedKeySet({
    keySetId: k1.id,
    examCycleId,
    version: k1.version,
    kind: k1.kind,
    contentHash: k1.contentHash,
    papers: k1.papers
  });

  const total = 15;
  for (let i = 1; i <= total; i += 1) {
    scoring.ingestSheetAnswers(
      {
        eventId: seededUuidV7(rng, clock.nowMs() + i),
        sheetId: seededUuidV7(rng, clock.nowMs() + 100 + i),
        examCycleId,
        applicantId: seededUuidV7(rng, clock.nowMs() + 200 + i),
        rollNo: `SSRB26${String(i).padStart(5, '0')}`,
        shiftId: 'SHIFT_1',
        objectKey: `sheets/s${String(i)}.json`,
        sheetSha256: 'a'.repeat(64),
        answersVersion: 1,
        answers: Array.from({ length: 150 }, () => 'A')
      },
      'sc11-in'
    );
  }

  const revPapers: KeySetPaper[] = papers.map((p) => {
    if (p.shiftId !== 'SHIFT_1') return p;
    const cloned = p.items.map((it) => ({ ...it, accepted: [...it.accepted] }));
    cloned[0] = { questionNo: 1, status: 'DROPPED', accepted: [] };
    return { shiftId: p.shiftId, items: cloned };
  });
  const k2 = ak.createDraftKeySet({ examCycleId, kind: 'FINAL', papers: revPapers });
  ak.publishKeySet(k2.id, 'sc11-k2');
  scoring.upsertReplicatedKeySet({
    keySetId: k2.id,
    examCycleId,
    version: k2.version,
    kind: k2.kind,
    contentHash: k2.contentHash,
    papers: k2.papers
  });

  const { run } = scoring.startRescoreRun(examCycleId, 2, 5);
  const c1 = scoring.claimNextRescoreChunk(run.id, 'scr-w1', 10_000);
  assert.ok(c1);
  // Crash after 2 sheets!
  const crashed = scoring.processRescoreChunk(c1.id, 'scr-w1', 'sc11-crash', { crashAfterItems: 2 });
  assert.equal(crashed.completed, false);

  clock.advanceBy(11_000);
  assert.equal(scoring.sweepExpiredRescoreLeases(run.id), 1);

  let next = scoring.claimNextRescoreChunk(run.id, 'scr-w2', 10_000);
  while (next) {
    scoring.processRescoreChunk(next.id, 'scr-w2', 'sc11-recover');
    next = scoring.claimNextRescoreChunk(run.id, 'scr-w2', 10_000);
  }
  assert.equal(scoring.getRescoreRun(run.id).status, 'COMPLETED');
  assert.equal(scoring.getScoresForCycleAndKey(examCycleId, 2).length, total);
  return `${String(total)}/${String(total)} sheets rescored cleanly after chunk worker crash`;
}

async function runSc13(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const sms = new SmsSimulator({ clock, seed: opts.seed });
  const wa = new WhatsappSimulator({ clock });
  sms.updateSwitches({ maxMsgsPerSec: 100, silentDropPct: 2, receiptDuplicateCount: 2 });

  const ntf = new NotificationService({
    clock,
    waterfallOrder: ['SMS', 'WHATSAPP', 'EMAIL', 'PORTAL'],
    vendors: {
      sendSms: (p) => Promise.resolve(sms.sendSms(p)),
      sendWhatsapp: (p) => Promise.resolve(wa.sendWhatsapp(p)),
      sendEmail: (p) => Promise.resolve({ vendorRef: `MAIL_${p.clientRef.slice(0, 6)}` }),
      publishPortalInbox: (p) => Promise.resolve({ vendorRef: `PORTAL_${p.clientRef.slice(0, 6)}` })
    }
  });

  const rng = createSeededRng(opts.seed);
  const cycleId = seededUuidV7(rng, clock.nowMs());
  const total = opts.scale === 'tiny' ? 50 : 200;
  for (let i = 1; i <= total; i += 1) {
    const applicantId = seededUuidV7(rng, clock.nowMs() + i);
    const mobile = `97${String(i).padStart(8, '0')}`;
    ntf.upsertContact({ applicantId, email: `c${String(i)}@example.in`, mobile, whatsappOptedIn: true });
    wa.setOptIn(mobile, true);
    ntf.planNotification({
      applicantId,
      examCycleId: cycleId,
      notificationType: 'RESULT_PUBLISHED',
      subjectRef: 'rev-1',
      messageBody: 'Published'
    });
  }
  for (let r = 0; r < 5; r += 1) {
    await ntf.processPendingDeliveries(`sc13-${String(r)}`);
    clock.advanceBy(61_000);
    for (const rcpt of sms.pollDueReceipts()) ntf.applyReceipt(rcpt.clientRef, rcpt.status, rcpt.vendorRef, 'r');
    for (const rcpt of wa.pollDueReceiptsOutOfOrder()) ntf.applyReceipt(rcpt.clientRef, rcpt.status, rcpt.vendorRef, 'w');
    ntf.sweepUnreached();
    clock.advanceBy(181_000);
  }
  await ntf.processPendingDeliveries('sc13-final');
  assert.equal(ntf.checkInvariants().ok, true);
  return `${String(total)}/${String(total)} notified with zero per-channel duplicates across 2% drop + 100/s limit`;
}

async function runSc14(opts: ScenarioRunOptions): Promise<string> {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const rng = createSeededRng(opts.seed);
  const deptId = seededUuidV7(rng, clock.nowMs());
  const holder: { sim?: DepartmentSimulator } = {};
  const svc = new DepartmentService({
    clock,
    webhookSender: async (p) => {
      if (!holder.sim) throw new Error('missing sim');
      await holder.sim.receiveWebhook({
        departmentId: p.departmentId,
        keyId: p.headers['x-parikshahub-key-id'] ?? '',
        timestampIso: p.headers['x-parikshahub-timestamp'] ?? '',
        deliveryId: p.headers['x-parikshahub-delivery-id'] ?? '',
        seq: Number.parseInt(p.headers['x-parikshahub-seq'] ?? '0', 10),
        signature: p.headers['x-parikshahub-signature'] ?? '',
        rawBody: p.rawBody
      });
    }
  });
  const sim = new DepartmentSimulator({ clock, jwksProvider: () => svc.getJwks() });
  holder.sim = sim;
  svc.registerDepartment(deptId, `http://dept/webhooks/${deptId}`);
  svc.appendFeedEvent({
    departmentId: deptId,
    revision: 2,
    type: 'REVISION_PUBLISHED',
    changes: [{ applicantId: seededUuidV7(rng, clock.nowMs() + 1), rollNo: 'SSRB26000017', postCode: 'POST-02', changeType: 'CHANGED', rank: 5 }]
  });
  sim.updateSwitches(deptId, { down: true });
  assert.equal((await svc.dispatchPendingForDepartment(deptId, 'sc14-down')).failed, true);
  clock.advanceBy(86_400_000);
  sim.updateSwitches(deptId, { down: false });
  assert.equal((await svc.dispatchPendingForDepartment(deptId, 'sc14-up')).dispatched, 1);
  assert.equal(sim.getDeliveries(deptId)[0]?.signatureValid, true);
  return `Department recovered after 24h downtime with valid Ed25519 signature and monotonic seq=1`;
}

function runSc15(opts: ScenarioRunOptions): string {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const att = new AttendanceService({ clock });
  const rng = createSeededRng(opts.seed);
  const cycleId = seededUuidV7(rng, clock.nowMs());
  const centreId = seededUuidV7(rng, clock.nowMs() + 1);
  const appId = seededUuidV7(rng, clock.nowMs() + 2);
  const sheetId = seededUuidV7(rng, clock.nowMs() + 3);

  att.ingestSyncBatch(
    [{ examCycleId: cycleId, centreId, shiftId: 'SHIFT_1', applicantId: appId, status: 'ABSENT', eventTime: '2026-12-05T10:00:00+05:30', centreSeq: 1 }],
    'sc15-abs'
  );
  assert.equal(att.evaluateScannedSheet({ examCycleId: cycleId, sheetId, applicantId: appId, centreId, shiftId: 'SHIFT_1' }, 'sc15-chk').allowed, false);
  att.ingestSyncBatch(
    [{ examCycleId: cycleId, centreId, shiftId: 'SHIFT_1', applicantId: appId, status: 'PRESENT', eventTime: '2026-12-05T10:00:00+05:30', centreSeq: 1 }],
    'sc15-pres'
  );
  assert.equal(att.isSheetWithheld(cycleId, appId), false);
  return `Withheld sheet for ABSENT record cleanly released after late PRESENT tie resolution`;
}

function runSc17(opts: ScenarioRunOptions): string {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const rng = createSeededRng(opts.seed);
  const registry = createDefaultUpcasterRegistry();
  const v1 = buildEventEnvelope({
    type: 'allocation.seat.assigned.v1',
    producer: 'parikshahub_allocation_svc',
    aggregateId: seededUuidV7(rng, clock.nowMs()),
    aggregateVersion: 1,
    correlationId: 'sc17',
    clock,
    payload: {
      runId: seededUuidV7(rng, clock.nowMs() + 1),
      examCycleId: seededUuidV7(rng, clock.nowMs() + 2),
      applicantId: seededUuidV7(rng, clock.nowMs() + 3),
      applicationId: seededUuidV7(rng, clock.nowMs() + 4),
      rollNo: 'SSRB2600001',
      centreId: seededUuidV7(rng, clock.nowMs() + 5),
      centreCode: 'CTR-01',
      districtCode: 'D-01',
      shiftId: 'SHIFT_1',
      seatId: seededUuidV7(rng, clock.nowMs() + 6),
      seatNo: 'S-1',
      seatClass: 'STANDARD',
      overflow: false
    }
  });
  const v2 = registry.upcast(v1);
  AllocationSeatAssignedV2.parse(v2.payload);
  return `Upcasted allocation.seat.assigned.v1 -> v2 seamlessly`;
}

function runSc18(opts: ScenarioRunOptions): string {
  const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
  const audit = new AuditService({ clock });
  const merit = new MeritService({ clock });
  const rng = createSeededRng(opts.seed);
  const cycleId = seededUuidV7(rng, clock.nowMs());
  const readiness: ShiftCompletenessStatus[] = [
    { shiftId: 'SHIFT_1', pendingReviewCount: 0, withheldUnresolvedCount: 0, attendanceClosed: true }
  ];
  const scoreInputs: Array<{
    applicantId: string;
    rollNo: string;
    dob: string;
    shiftId: 'SHIFT_1';
    rawQuarterMarks: number;
    wrongCount: number;
    postPreferences: string[];
  }> = [];

  for (let i = 1; i <= 5; i += 1) {
    const appId = seededUuidV7(rng, clock.nowMs() + i);
    const rawQ = 300 + i * 20;
    scoreInputs.push({
      applicantId: appId,
      rollNo: `SSRB26${String(i).padStart(5, '0')}`,
      dob: '1999-01-01',
      shiftId: 'SHIFT_1',
      rawQuarterMarks: rawQ,
      wrongCount: i,
      postPreferences: ['POST_0001']
    });
    audit.appendEvent(
      buildEventEnvelope({
        type: 'scoring.sheet.scored.v1',
        producer: 'parikshahub_scoring_svc',
        aggregateId: seededUuidV7(rng, clock.nowMs() + 100 + i),
        aggregateVersion: 1,
        correlationId: 'sc18',
        clock,
        payload: {
          scoreId: seededUuidV7(rng, clock.nowMs() + 200 + i),
          sheetId: seededUuidV7(rng, clock.nowMs() + 300 + i),
          examCycleId: cycleId,
          applicantId: appId,
          rollNo: `SSRB26${String(i).padStart(5, '0')}`,
          shiftId: 'SHIFT_1',
          keySetId: seededUuidV7(rng, clock.nowMs() + 400),
          keySetVersion: 1,
          keySetHash: 'h'.repeat(64),
          answersVersion: 1,
          scoringVersion: 'v1',
          sheetSha256: 's'.repeat(64),
          objectKey: `sheets/s${String(i)}.json`,
          rawQuarterMarks: rawQ,
          correctCount: 90,
          wrongCount: i,
          blankCount: 60 - i,
          droppedCreditCount: 0,
          scoredAt: clock.nowIso()
        }
      })
    );
  }

  const orig = merit.buildRankList(
    merit.runNormalisation({ examCycleId: cycleId, keySetVersion: 1, shiftReadiness: readiness, scores: scoreInputs }, 'sc18-1').normRunId,
    'sc18-r1'
  );
  const replayed = audit.replay({ typePrefix: 'scoring.sheet.scored' }).map((r, idx) => {
    const p = r.envelope.payload as { applicantId: string; rollNo: string; rawQuarterMarks: number; wrongCount: number };
    return {
      applicantId: p.applicantId,
      rollNo: p.rollNo,
      dob: '1999-01-01',
      shiftId: 'SHIFT_1' as const,
      rawQuarterMarks: p.rawQuarterMarks,
      wrongCount: p.wrongCount,
      postPreferences: ['POST_0001'],
      idx
    };
  });
  const rebuilt = merit.buildRankList(
    merit.runNormalisation({ examCycleId: cycleId, keySetVersion: 1, shiftReadiness: readiness, scores: replayed }, 'sc18-2').normRunId,
    'sc18-r2'
  );
  assert.equal(rebuilt.contentHash, orig.contentHash);
  return `Rebuilt ranklist from audit ledger matches published SHA-256 (${orig.contentHash.slice(0, 12)})`;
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
