import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { HubSimulator } from '@parikshahub/parikshahub_sim_hub_svc/simulator';
import { buildApp } from '../src/app.js';
import { ScanningService } from '../src/service.js';

describe('parikshahub_scanning_svc (SC-07, SC-16, D-18)', () => {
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

    const examCycleId = '01950000-0000-7000-8000-000000000001';
    const sheet1 = hubSim.generateSyntheticSheet({
      seed: 101,
      sheetSerial: 'SER-10001',
      shiftId: 'SHIFT_1',
      centreId: '01950000-0000-7000-8000-000000000050',
      applicantId: '01950000-0000-7000-8000-000000000101',
      rollNo: 'SSRB2600000011'
    });

    const batchId1 = '01950000-0000-7000-8000-000000000201';
    await request(app)
      .post('/scanning/batches')
      .set('x-hub-id', 'HUB_01')
      .send({
        batchId: batchId1,
        examCycleId,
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
    const sessionId = initRes.body.sessionId;

    // Upload 40% then break!
    const splitPoint = Math.floor(sheet1.sizeBytes * 0.4);
    await request(app)
      .patch(`/scanning/uploads/${sessionId}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-offset', '0')
      .send(sheet1.imageBuffer.subarray(0, splitPoint))
      .expect(200);

    // Partial commit rejected with 409 missing items
    await request(app)
      .post(`/scanning/batches/${batchId1}/commit`)
      .set('x-hub-id', 'HUB_01')
      .expect(409);

    // Resume after querying HEAD Upload-Offset
    const headRes = await request(app).head(`/scanning/uploads/${sessionId}`).expect(200);
    const resumeOffset = Number(headRes.headers['upload-offset']);
    expect(resumeOffset).toBe(splitPoint);

    const finishRes = await request(app)
      .patch(`/scanning/uploads/${sessionId}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-offset', String(resumeOffset))
      .send(sheet1.imageBuffer.subarray(resumeOffset))
      .expect(200);
    expect(finishRes.body.completed).toBe(true);

    const commit1 = await request(app)
      .post(`/scanning/batches/${batchId1}/commit`)
      .set('x-hub-id', 'HUB_01')
      .expect(200);
    expect(commit1.body.storedCount).toBe(1);

    // Another hub uploads the exact same batch twice under a new batchId -> deduped, zero double store/score!
    const batchId2 = '01950000-0000-7000-8000-000000000202';
    await request(app)
      .post('/scanning/batches')
      .set('x-hub-id', 'HUB_02')
      .send({
        batchId: batchId2,
        examCycleId,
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
      .patch(`/scanning/uploads/${init2.body.sessionId}`)
      .set('Content-Type', 'application/octet-stream')
      .set('x-offset', '0')
      .send(sheet1.imageBuffer)
      .expect(200);
    const commit2 = await request(app)
      .post(`/scanning/batches/${batchId2}/commit`)
      .set('x-hub-id', 'HUB_02')
      .expect(200);

    expect(commit2.body.storedCount).toBe(0);
    expect(commit2.body.dedupedCount).toBe(1);
    expect(scanning.getAllSheets()).toHaveLength(1);
    expect(
      scanning.getEmittedEvents().filter((e) => e.type === 'scanning.sheet.stored.v1')
    ).toHaveLength(1);
    expect(
      scanning.getEmittedEvents().filter((e) => e.type === 'scanning.sheet.read.v1')
    ).toHaveLength(1);
  });

  it('SC-16: quarantines corrupt image without blocking valid sheets behind it', async () => {
    const clock = new VirtualClock(1_765_000_000_000);
    const hubSim = new HubSimulator({ clock });
    const scanning = new ScanningService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    const corrupt = hubSim.generateSyntheticSheet({
      seed: 1,
      sheetSerial: 'SER-CORRUPT',
      shiftId: 'SHIFT_1',
      centreId: '01950000-0000-7000-8000-000000000050',
      applicantId: '01950000-0000-7000-8000-000000000110',
      rollNo: 'SSRB2600000110',
      corrupt: true
    });
    const valid = hubSim.generateSyntheticSheet({
      seed: 2,
      sheetSerial: 'SER-VALID',
      shiftId: 'SHIFT_1',
      centreId: '01950000-0000-7000-8000-000000000050',
      applicantId: '01950000-0000-7000-8000-000000000111',
      rollNo: 'SSRB2600000111'
    });

    const batchId = '01950000-0000-7000-8000-000000000299';
    scanning.createOrGetBatch({
      hubId: 'HUB_01',
      batchId,
      examCycleId,
      items: [corrupt, valid].map((s) => ({
        sheetSerial: s.sheetSerial,
        shiftId: s.shiftId,
        centreId: s.centreId,
        applicantId: s.applicantId,
        rollNo: s.rollNo,
        sha256: s.sha256,
        sizeBytes: s.sizeBytes
      }))
    });

    for (const s of [corrupt, valid]) {
      const ses = scanning.initUploadSession({ batchId, sheetSerial: s.sheetSerial });
      await scanning.appendUploadChunk(ses.id, 0, s.imageBuffer);
    }

    await scanning.commitBatch('HUB_01', batchId, 'corr-q');
    expect(scanning.getSheetBySerial('SER-CORRUPT')?.status).toBe('QUARANTINED');
    expect(scanning.getSheetBySerial('SER-VALID')?.status).toBe('READ');
  });
});
