import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import { buildAnswers, createSeededRng } from '@parikshahub/testkit';
import { createLogger } from '@parikshahub/telemetry';
import { HubSimulator } from '@parikshahub/parikshahub_sim_hub_svc/simulator';
import { buildApp } from '../src/app.js';
import { ScanningService } from '../src/service.js';

const EXAM_CYCLE_ID = '01950000-0000-7000-8000-000000000001';
const CENTRE_1 = '01950000-0000-7000-8000-000000000050';

describe('parikshahub_scanning_svc (SCN-01..23, SC-07, SC-08, SC-16, D-18)', () => {
  it('SC-07: breaks upload at 40%, resumes via HEAD offset, and dedupes duplicate batch from another hub', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const hubSim = new HubSimulator({ clock });
    const scanning = new ScanningService({ clock });
    const app = buildApp({
      serviceName: 'parikshahub_scanning_svc',
      scanning,
      logger: createLogger({ service: 'scn', level: 'silent' }),
      isReady: async () => true
    });

    const sheet1 = hubSim.generateSyntheticSheet({
      seed: 101,
      sheetSerial: 'SER-10001',
      shiftId: 'SHIFT_1',
      centreId: CENTRE_1,
      applicantId: '01950000-0000-7000-8000-000000000101',
      rollNo: 'SSRB2600000011'
    });

    const batchId1 = '01950000-0000-7000-8000-000000000201';
    await request(app)
      .post('/scanning/batches')
      .set('x-hub-id', 'HUB_01')
      .send({
        batchId: batchId1,
        examCycleId: EXAM_CYCLE_ID,
        items: [
          {
            sheetSerial: sheet1.sheetSerial,
            shiftId: sheet1.shiftId,
            centreId: sheet1.centreId,
            applicantId: sheet1.applicantId,
            rollNo: sheet1.rollNo,
            sha256: sheet1.sha256,
            sizeBytes: sheet1.sizeBytes
          }
        ]
      })
      .expect(201);

    const initRes = await request(app)
      .post('/scanning/uploads/init')
      .send({ batchId: batchId1, sheetSerial: sheet1.sheetSerial })
      .expect(201);
    const sessionId = (initRes.body as { sessionId: string }).sessionId;

    const splitPoint = Math.floor(sheet1.sizeBytes * 0.4);
    await request(app)
      .patch(`/scanning/uploads/${sessionId}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-offset', '0')
      .send(sheet1.imageBuffer.subarray(0, splitPoint))
      .expect(200);

    // Partial commit rejected with 409 missing items & batch status shows resume hint (SCN-04, SCN-16)
    await request(app)
      .post(`/scanning/batches/${batchId1}/commit`)
      .set('x-hub-id', 'HUB_01')
      .expect(409);
    const statusRes = await request(app)
      .get(`/scanning/batches/${batchId1}/status`)
      .set('x-hub-id', 'HUB_01')
      .expect(200);
    expect((statusRes.body as { missingItems: unknown[] }).missingItems).toHaveLength(1);

    const headRes = await request(app).head(`/scanning/uploads/${sessionId}`).expect(200);
    const resumeOffset = Number(headRes.headers['upload-offset']);
    expect(resumeOffset).toBe(splitPoint);

    const finishRes = await request(app)
      .patch(`/scanning/uploads/${sessionId}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-offset', String(resumeOffset))
      .send(sheet1.imageBuffer.subarray(resumeOffset))
      .expect(200);
    expect((finishRes.body as { completed: boolean }).completed).toBe(true);

    const commit1 = await request(app)
      .post(`/scanning/batches/${batchId1}/commit`)
      .set('x-hub-id', 'HUB_01')
      .expect(200);
    expect((commit1.body as { storedCount: number }).storedCount).toBe(1);

    // Same batch repeat is no-op; different batchId + same sheet from another hub dedupes cleanly (SCN-05)
    const batchId2 = '01950000-0000-7000-8000-000000000202';
    await request(app)
      .post('/scanning/batches')
      .set('x-hub-id', 'HUB_02')
      .send({
        batchId: batchId2,
        examCycleId: EXAM_CYCLE_ID,
        items: [
          {
            sheetSerial: sheet1.sheetSerial,
            shiftId: sheet1.shiftId,
            centreId: sheet1.centreId,
            applicantId: sheet1.applicantId,
            rollNo: sheet1.rollNo,
            sha256: sheet1.sha256,
            sizeBytes: sheet1.sizeBytes
          }
        ]
      })
      .expect(201);
    const init2 = await request(app)
      .post('/scanning/uploads/init')
      .send({ batchId: batchId2, sheetSerial: sheet1.sheetSerial })
      .expect(201);
    await request(app)
      .patch(`/scanning/uploads/${(init2.body as { sessionId: string }).sessionId}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-offset', '0')
      .send(sheet1.imageBuffer)
      .expect(200);
    const commit2 = await request(app)
      .post(`/scanning/batches/${batchId2}/commit`)
      .set('x-hub-id', 'HUB_02')
      .expect(200);

    expect((commit2.body as { storedCount: number }).storedCount).toBe(0);
    expect((commit2.body as { dedupedCount: number }).dedupedCount).toBe(1);
    expect(scanning.getAllSheets()).toHaveLength(1);
    expect(
      scanning.getEmittedEvents().filter((e) => e.type === 'scanning.sheet.stored.v1')
    ).toHaveLength(1);
  });

  it('SC-16 & SCN-06/12/13/15/17/18/21: quarantine w/ ops alert, D-18 conflict double-entry review, lease expiry, reconcile, 429 rate-limit, image RBAC/IDOR', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const hubSim = new HubSimulator({ clock });
    const scanning = new ScanningService({
      clock,
      hubRateCapacity: 4,
      hubRateRefillPerSec: 1
    });
    const app = buildApp({
      serviceName: 'parikshahub_scanning_svc',
      scanning,
      logger: createLogger({ service: 'scn', level: 'silent' }),
      isReady: async () => true
    });

    const corrupt = hubSim.generateSyntheticSheet({
      seed: 1,
      sheetSerial: 'SER-CORRUPT',
      shiftId: 'SHIFT_1',
      centreId: CENTRE_1,
      applicantId: '01950000-0000-7000-8000-000000000110',
      rollNo: 'SSRB2600000110',
      corrupt: true
    });
    const valid = hubSim.generateSyntheticSheet({
      seed: 2,
      sheetSerial: 'SER-VALID',
      shiftId: 'SHIFT_1',
      centreId: CENTRE_1,
      applicantId: '01950000-0000-7000-8000-000000000111',
      rollNo: 'SSRB2600000111'
    });
    const unreadable = hubSim.generateSyntheticSheet({
      seed: 3,
      sheetSerial: 'SER-UNREAD',
      shiftId: 'SHIFT_1',
      centreId: CENTRE_1,
      applicantId: '01950000-0000-7000-8000-000000000112',
      rollNo: 'SSRB2600000112',
      unreadable: true
    });

    const batchId = '01950000-0000-7000-8000-000000000299';
    scanning.createOrGetBatch({
      hubId: 'HUB_01',
      batchId,
      examCycleId: EXAM_CYCLE_ID,
      items: [corrupt, valid, unreadable].map((s) => ({
        sheetSerial: s.sheetSerial,
        shiftId: s.shiftId,
        centreId: s.centreId,
        applicantId: s.applicantId,
        rollNo: s.rollNo,
        sha256: s.sha256,
        sizeBytes: s.sizeBytes
      }))
    });
    for (const s of [corrupt, valid, unreadable]) {
      const ses = scanning.initUploadSession({ batchId, sheetSerial: s.sheetSerial });
      await scanning.appendUploadChunk(ses.id, 0, s.imageBuffer);
    }
    await scanning.commitBatch('HUB_01', batchId, 'corr-q');

    expect(scanning.getSheetBySerial('SER-CORRUPT')?.status).toBe('QUARANTINED');
    expect(scanning.getSheetBySerial('SER-VALID')?.status).toBe('READ');
    expect(scanning.getSheetBySerial('SER-UNREAD')?.status).toBe('NEEDS_REVIEW');
    expect(scanning.getOpsAlerts()).toHaveLength(1);

    // D-18 conflict: same serial 'SER-VALID', different hash -> keeps first, creates double-entry task!
    const validConflict = hubSim.generateSyntheticSheet({
      seed: 999,
      sheetSerial: 'SER-VALID',
      shiftId: 'SHIFT_1',
      centreId: CENTRE_1,
      applicantId: '01950000-0000-7000-8000-000000000111',
      rollNo: 'SSRB2600000111'
    });
    const batchConflict = '01950000-0000-7000-8000-000000000298';
    scanning.createOrGetBatch({
      hubId: 'HUB_02',
      batchId: batchConflict,
      examCycleId: EXAM_CYCLE_ID,
      items: [
        {
          sheetSerial: validConflict.sheetSerial,
          shiftId: validConflict.shiftId,
          centreId: validConflict.centreId,
          applicantId: validConflict.applicantId,
          rollNo: validConflict.rollNo,
          sha256: validConflict.sha256,
          sizeBytes: validConflict.sizeBytes
        }
      ]
    });
    const sesC = scanning.initUploadSession({ batchId: batchConflict, sheetSerial: 'SER-VALID' });
    await scanning.appendUploadChunk(sesC.id, 0, validConflict.imageBuffer);
    const commitC = await scanning.commitBatch('HUB_02', batchConflict, 'corr-d18');
    expect(commitC.conflictCount).toBe(1);
    expect(scanning.getSheetBySerial('SER-VALID')?.sha256).toBe(valid.sha256);

    // Review lease + expiry + double-entry resolution (SCN-12, SCN-21)
    const tasks = scanning.getReviewTasks();
    const conflictTask = tasks.find((t) => t.reason.startsWith('SERIAL_HASH_CONFLICT'));
    expect(conflictTask).toBeDefined();
    if (conflictTask) {
      const c1 = await scanning.claimReviewTask({
        taskId: conflictTask.id,
        reviewerId: '01950000-0000-7000-8000-000000000501',
        leaseMs: 5_000
      });
      expect(c1?.leaseOwner).toBe('01950000-0000-7000-8000-000000000501');

      clock.advanceBy(6_000);
      expect(await scanning.sweepExpiredReviewLeases()).toBe(1);

      const ans1 = buildAnswers(createSeededRng(10), 150);
      const ansDiff = buildAnswers(createSeededRng(11), 150);
      // Reviewer 1 submits
      const r1 = await scanning.submitReviewDecision(
        {
          taskId: conflictTask.id,
          reviewerId: '01950000-0000-7000-8000-000000000501',
          answers: ans1,
          doubleEntry: true
        },
        'rev-1'
      );
      expect(r1.waitingSecondReviewer).toBe(true);
      // Reviewer 2 submits differing answers -> dispute triggers restart
      const r2Dispute = await scanning.submitReviewDecision(
        {
          taskId: conflictTask.id,
          reviewerId: '01950000-0000-7000-8000-000000000502',
          answers: ansDiff
        },
        'rev-2'
      );
      expect(r2Dispute.disputeDetected).toBe(true);
      // Reviewer 1 & 2 agree -> completed + event emitted!
      await scanning.submitReviewDecision(
        { taskId: conflictTask.id, reviewerId: '01950000-0000-7000-8000-000000000501', answers: ans1 },
        'rev-3'
      );
      const r2Ok = await scanning.submitReviewDecision(
        { taskId: conflictTask.id, reviewerId: '01950000-0000-7000-8000-000000000502', answers: ans1 },
        'rev-4'
      );
      expect(r2Ok.completed).toBe(true);
    }

    // Centre-shift attendance reconciliation blocks closure when discrepancy/quarantine exists (SCN-15)
    await scanning.consumeBrokerEvent(
      buildEventEnvelope({
        type: 'attendance.centre-shift.closed.v1',
        producer: 'parikshahub_attendance_svc',
        aggregateId: CENTRE_1,
        aggregateVersion: 1,
        correlationId: 'att-1',
        clock,
        payload: {
          examCycleId: EXAM_CYCLE_ID,
          centreId: CENTRE_1,
          shiftId: 'SHIFT_1',
          presentCount: 5,
          absentCount: 0,
          closedAt: clock.nowIso()
        }
      })
    );
    const recBlocked = await request(app)
      .get(`/reconcile/${CENTRE_1}/SHIFT_1?examCycleId=${EXAM_CYCLE_ID}`)
      .expect(200);
    expect((recBlocked.body as { closureBlocked: boolean }).closureBlocked).toBe(true);

    // Image access control (SCN-18, INV-10)
    const sheetId = scanning.getSheetBySerial('SER-VALID')!.id;
    await request(app)
      .get(`/sheets/${sheetId}/image-url`)
      .set('x-principal-role', 'candidate')
      .set('x-principal-id', '01950000-0000-7000-8000-999999999999')
      .expect(403);
    await request(app)
      .get(`/sheets/${sheetId}/image-url`)
      .set('x-principal-role', 'candidate')
      .set('x-principal-id', valid.applicantId)
      .expect(200);

    // Hub rate-limit back-pressure returns 429 + Retry-After (SCN-17)
    let got429 = false;
    let retryHeader = '';
    for (let i = 0; i < 6; i++) {
      const rlRes = await request(app)
        .post('/scanning/batches')
        .set('x-hub-id', 'HUB_QUOTA')
        .send({
          batchId: `01950000-0000-7000-8999-${String(i + 1).padStart(12, '0')}`,
          examCycleId: EXAM_CYCLE_ID,
          items: [
            {
              sheetSerial: `SER-RL-${String(i)}`,
              shiftId: 'SHIFT_1',
              centreId: CENTRE_1,
              applicantId: valid.applicantId,
              rollNo: valid.rollNo,
              sha256: valid.sha256,
              sizeBytes: valid.sizeBytes
            }
          ]
        });
      if (rlRes.status === 429) {
        got429 = true;
        retryHeader = rlRes.headers['retry-after'] ?? '';
        break;
      }
    }
    expect(got429).toBe(true);
    expect(Number(retryHeader)).toBeGreaterThanOrEqual(1);
  });

  it('SCN-14 (SC-08): 3,000 unreadable sheets route to review queue while 50 valid sheets proceed to READ/scoring (D-09)', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const hubSim = new HubSimulator({ clock });
    const scanning = new ScanningService({ clock });

    const unreadCount = 3_000;
    const validCount = 50;
    const allSpecs = [];
    for (let i = 0; i < unreadCount; i++) {
      allSpecs.push(
        hubSim.generateSyntheticSheet({
          seed: 5000 + i,
          sheetSerial: `SER-SC08-U-${String(i)}`,
          shiftId: 'SHIFT_1',
          centreId: CENTRE_1,
          applicantId: `01950000-0000-7000-9000-${String(i + 1).padStart(12, '0')}`,
          rollNo: `SSRB26${String(100000 + i)}1`,
          unreadable: true,
          padBytes: 8
        })
      );
    }
    for (let i = 0; i < validCount; i++) {
      allSpecs.push(
        hubSim.generateSyntheticSheet({
          seed: 9000 + i,
          sheetSerial: `SER-SC08-V-${String(i)}`,
          shiftId: 'SHIFT_1',
          centreId: CENTRE_1,
          applicantId: `01950000-0000-7000-9100-${String(i + 1).padStart(12, '0')}`,
          rollNo: `SSRB26${String(200000 + i)}1`,
          unreadable: false,
          padBytes: 8
        })
      );
    }

    const batchId = '01950000-0000-7000-8000-000000000808';
    scanning.createOrGetBatch({
      hubId: 'HUB_BULK',
      batchId,
      examCycleId: EXAM_CYCLE_ID,
      items: allSpecs.map((s) => ({
        sheetSerial: s.sheetSerial,
        shiftId: s.shiftId,
        centreId: s.centreId,
        applicantId: s.applicantId,
        rollNo: s.rollNo,
        sha256: s.sha256,
        sizeBytes: s.sizeBytes
      }))
    });

    for (const s of allSpecs) {
      const ses = scanning.initUploadSession({ batchId, sheetSerial: s.sheetSerial });
      await scanning.appendUploadChunk(ses.id, 0, s.imageBuffer);
    }

    await scanning.commitBatch('HUB_BULK', batchId, 'sc08-commit');

    const readEvents = scanning.getEmittedEvents().filter((e) => e.type === 'scanning.sheet.read.v1');
    const reviewEvents = scanning
      .getEmittedEvents()
      .filter((e) => e.type === 'scanning.sheet.needs-review.v1');

    expect(readEvents).toHaveLength(validCount);
    expect(reviewEvents).toHaveLength(unreadCount);
    expect(scanning.getReviewTasks()).toHaveLength(unreadCount);

    // Policy D-09: valid sheets read/scored immediately while shift reconciliation/closure waits for open review tasks
    const rec = await scanning.reconcileCentreShift({
      examCycleId: EXAM_CYCLE_ID,
      centreId: CENTRE_1,
      shiftId: 'SHIFT_1'
    });
    expect(rec.openReviewCount).toBe(unreadCount);
    expect(rec.closureBlocked).toBe(true);
  }, 30_000);

  it('SCN-22 property-based: random interleavings of {break, resume, duplicate batch, corrupt, redeliver} satisfy INV-4', async () => {
    const scenarioArb = fc.array(
      fc.record({
        breakPct: fc.integer({ min: 10, max: 90 }),
        duplicate: fc.boolean(),
        corrupt: fc.boolean(),
        redeliver: fc.boolean()
      }),
      { minLength: 2, maxLength: 6 }
    );

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (steps) => {
        const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
        const hubSim = new HubSimulator({ clock });
        const scanning = new ScanningService({ clock });

        for (let i = 0; i < steps.length; i++) {
          const st = steps[i]!;
          const spec = hubSim.generateSyntheticSheet({
            seed: 700 + i,
            sheetSerial: `SER-PBT-${String(i)}`,
            shiftId: 'SHIFT_1',
            centreId: CENTRE_1,
            applicantId: `01950000-0000-7000-9200-${String(i + 1).padStart(12, '0')}`,
            rollNo: `SSRB26${String(300000 + i)}1`,
            corrupt: st.corrupt,
            padBytes: 64
          });
          const batchId = `01950000-0000-7000-9300-${String(i + 1).padStart(12, '0')}`;
          const item = {
            sheetSerial: spec.sheetSerial,
            shiftId: spec.shiftId,
            centreId: spec.centreId,
            applicantId: spec.applicantId,
            rollNo: spec.rollNo,
            sha256: spec.sha256,
            sizeBytes: spec.sizeBytes
          };
          scanning.createOrGetBatch({ hubId: 'HUB_PBT', batchId, examCycleId: EXAM_CYCLE_ID, items: [item] });
          const ses = scanning.initUploadSession({ batchId, sheetSerial: spec.sheetSerial });
          const split = Math.floor((spec.sizeBytes * st.breakPct) / 100);
          await scanning.appendUploadChunk(ses.id, 0, spec.imageBuffer.subarray(0, split));
          await scanning.appendUploadChunk(ses.id, split, spec.imageBuffer.subarray(split));
          await scanning.commitBatch('HUB_PBT', batchId, `pbt-${String(i)}`);

          if (st.redeliver) {
            await scanning.commitBatch('HUB_PBT', batchId, `pbt-redel-${String(i)}`);
          }
          if (st.duplicate) {
            const dupBatchId = `01950000-0000-7000-9400-${String(i + 1).padStart(12, '0')}`;
            scanning.createOrGetBatch({ hubId: 'HUB_PBT_2', batchId: dupBatchId, examCycleId: EXAM_CYCLE_ID, items: [item] });
            const dupSes = scanning.initUploadSession({ batchId: dupBatchId, sheetSerial: spec.sheetSerial });
            await scanning.appendUploadChunk(dupSes.id, 0, spec.imageBuffer);
            await scanning.commitBatch('HUB_PBT_2', dupBatchId, `pbt-dup-${String(i)}`);
          }
        }

        // Exact sheet count equals unique uploaded specs, zero lost, zero duplicated
        expect(scanning.getAllSheets()).toHaveLength(steps.length);
        expect(scanning.checkInvariants().ok).toBe(true);
      }),
      { numRuns: 10 }
    );
  });
});
