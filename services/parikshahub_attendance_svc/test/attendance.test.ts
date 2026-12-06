import { describe, it, expect } from 'vitest';
import request from 'supertest';
import fc from 'fast-check';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { AttendanceService, type RawAttendanceSyncEvent } from '../src/service.js';

const CYCLE_ID = '01950000-0000-7000-8000-000000000001';
const CENTRE_A = '01950000-0000-7000-8000-00000000c001';
const CENTRE_B = '01950000-0000-7000-8000-00000000c002';

describe('parikshahub_attendance_svc (ATT-01..10, SC-15)', () => {
  it('ATT-02/03/07/09 (SC-15): converges on out-of-order/hours-late events, withholds sheet for absent candidate, and releases on late PRESENT correction', () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const appId = '01950000-0000-7000-8000-00000000a001';
    const sheetId = '01950000-0000-7000-8000-00000000e001';

    const att1 = new AttendanceService({ clock });
    const att2 = new AttendanceService({ clock });

    const evA: RawAttendanceSyncEvent = {
      examCycleId: CYCLE_ID,
      centreId: CENTRE_A,
      shiftId: 'SHIFT_1',
      applicantId: appId,
      status: 'ABSENT',
      eventTime: '2026-12-05T10:05:00+05:30',
      centreSeq: 1
    };
    const evB: RawAttendanceSyncEvent = {
      examCycleId: CYCLE_ID,
      centreId: CENTRE_A,
      shiftId: 'SHIFT_1',
      applicantId: appId,
      status: 'PRESENT',
      eventTime: '2026-12-05T10:05:00+05:30', // exact tie -> PRESENT wins (D-19)
      centreSeq: 2
    };
    const evOlder: RawAttendanceSyncEvent = {
      examCycleId: CYCLE_ID,
      centreId: CENTRE_A,
      shiftId: 'SHIFT_1',
      applicantId: appId,
      status: 'ABSENT',
      eventTime: '2026-12-05T09:50:00+05:30', // older than current -> must not emit change!
      centreSeq: 3
    };

    // Order A -> sheet arrives -> B -> older event arrived hours late
    const changed1 = att1.ingestSyncBatch([evA], 'c1');
    expect(changed1).toBe(1);

    const sheetCheck = att1.evaluateScannedSheet(
      { examCycleId: CYCLE_ID, sheetId, applicantId: appId, centreId: CENTRE_A, shiftId: 'SHIFT_1' },
      'c-sheet'
    );
    expect(sheetCheck).toEqual({ allowed: false, reason: 'ABSENT_CANDIDATE' });
    expect(att1.isSheetWithheld(CYCLE_ID, appId)).toBe(true);
    expect(
      att1.getAnomalies().some((a) => a.anomalyType === 'SHEET_FOR_ABSENT' && a.status === 'OPEN')
    ).toBe(true);

    // Late PRESENT correction arrives -> releases withheld sheet and resolves anomaly!
    const changed2 = att1.ingestSyncBatch([evB], 'c2');
    expect(changed2).toBe(1);
    expect(att1.isSheetWithheld(CYCLE_ID, appId)).toBe(false);
    expect(
      att1
        .getAnomalies()
        .every((a) => a.anomalyType !== 'SHEET_FOR_ABSENT' || a.status === 'CLEARED')
    ).toBe(true);

    // Stale event arriving hours late must not flip PRESENT back or emit a duplicate marked event
    const markedBefore = att1
      .getOutbox()
      .filter((e) => e.type === 'attendance.candidate.marked.v1').length;
    const changed3 = att1.ingestSyncBatch([evOlder], 'c-stale');
    expect(changed3).toBe(0);
    const markedAfter = att1
      .getOutbox()
      .filter((e) => e.type === 'attendance.candidate.marked.v1').length;
    expect(markedAfter).toBe(markedBefore);

    att2.ingestSyncBatch([evB, evOlder, evA, evB], 'c3');
    expect(att1.getStatus(CYCLE_ID, CENTRE_A, 'SHIFT_1', appId)).toBe('PRESENT');
    expect(att2.getStatus(CYCLE_ID, CENTRE_A, 'SHIFT_1', appId)).toBe('PRESENT');
  });

  it('ATT-04/05/06/08: validates roster allocation via RabbitMQ consumer, enforces closure anomaly gate & waiver, and supports controller override + centre stats', async () => {
    const clock = new VirtualClock(1_796_536_000_000);
    const svc = new AttendanceService({ clock });
    const app = buildApp({
      serviceName: 'parikshahub_attendance_svc',
      attendance: svc,
      logger: createLogger({ service: 'attendance-test', level: 'silent' }),
      isReady: async () => true
    });

    const appOk = '01950000-0000-7000-8000-00000000a010';
    const appWrong = '01950000-0000-7000-8000-00000000a011';
    const sheetOk = '01950000-0000-7000-8000-00000000e010';

    // Consume allocation.seat.assigned.v1 -> replicate candidate centre-shift assignment
    await svc.consumeBrokerEvent(
      buildEventEnvelope({
        type: 'allocation.seat.assigned.v1',
        producer: 'parikshahub_allocation_svc',
        aggregateId: appWrong,
        aggregateVersion: 1,
        correlationId: 'alloc-1',
        clock,
        payload: {
          runId: '01950000-0000-7000-8000-00000000d001',
          examCycleId: CYCLE_ID,
          applicationId: '01950000-0000-7000-8000-00000000a111',
          applicantId: appWrong,
          rollNo: 'PH2026-000011',
          centreId: CENTRE_B,
          centreCode: 'CTR-B',
          districtCode: 'BLR',
          shiftId: 'SHIFT_2',
          seatId: '01950000-0000-7000-8000-00000000e011',
          seatNo: 'B-101',
          seatClass: 'STANDARD',
          overflow: false
        }
      })
    );

    // Sync candidate allocated to CENTRE_B/SHIFT_2 at CENTRE_A/SHIFT_1 -> WRONG_CENTRE_SHIFT anomaly
    // Sync appOk as ABSENT initially
    const syncRes = await request(app)
      .post('/attendance/sync')
      .send({
        events: [
          {
            examCycleId: CYCLE_ID,
            centreId: CENTRE_A,
            shiftId: 'SHIFT_1',
            applicantId: appWrong,
            status: 'PRESENT',
            eventTime: '2026-12-05T10:00:00+05:30',
            centreSeq: 10
          },
          {
            examCycleId: CYCLE_ID,
            centreId: CENTRE_A,
            shiftId: 'SHIFT_1',
            applicantId: appOk,
            status: 'ABSENT',
            eventTime: '2026-12-05T10:00:00+05:30',
            centreSeq: 11
          }
        ]
      });
    expect(syncRes.status).toBe(202);
    expect(syncRes.body.changed).toBe(2);

    // scanning.sheet.stored.v1 arrives for ABSENT appOk -> emits attendance.anomaly.sheet-for-absent.v1
    const scanConsume = await svc.consumeBrokerEvent(
      buildEventEnvelope({
        type: 'scanning.sheet.stored.v1',
        producer: 'parikshahub_scanning_svc',
        aggregateId: sheetOk,
        aggregateVersion: 1,
        correlationId: 'scn-1',
        clock,
        payload: {
          examCycleId: CYCLE_ID,
          sheetId: sheetOk,
          batchId: '01950000-0000-7000-8000-00000000b001',
          hubId: 'HUB-A',
          sheetSerial: 'SH-0001',
          applicantId: appOk,
          rollNo: 'PH2026-000010',
          centreId: CENTRE_A,
          shiftId: 'SHIFT_1',
          objectKey: 'sheets/sh-0001.tiff',
          sha256: 'a'.repeat(64),
          storedAt: clock.nowIso()
        }
      })
    );
    expect(scanConsume).toEqual({ handled: true, deduped: false });
    expect(svc.isSheetWithheld(CYCLE_ID, appOk)).toBe(true);
    expect(
      svc.getOutbox().some((e) => e.type === 'attendance.anomaly.sheet-for-absent.v1')
    ).toBe(true);

    // Check anomalies API lists both WRONG_CENTRE_SHIFT and SHEET_FOR_ABSENT
    const anomRes = await request(app)
      .get('/attendance/anomalies')
      .query({ examCycleId: CYCLE_ID });
    expect(anomRes.status).toBe(200);
    expect(anomRes.body.anomalies).toHaveLength(2);

    // Closing shift without waiver fails (409) when OPEN anomalies exist
    const blockedClose = await request(app)
      .post('/attendance/close-shift')
      .send({ examCycleId: CYCLE_ID, centreId: CENTRE_A, shiftId: 'SHIFT_1' });
    expect(blockedClose.status).toBe(409);

    // Controller override resolves appOk -> PRESENT with audited reason
    const overrideRes = await request(app)
      .post('/attendance/override')
      .set('x-principal-id', 'controller-01')
      .send({
        examCycleId: CYCLE_ID,
        centreId: CENTRE_A,
        shiftId: 'SHIFT_1',
        applicantId: appOk,
        status: 'PRESENT',
        reason: 'Biometric sign-in sheet verified manually by observer'
      });
    expect(overrideRes.status).toBe(200);
    expect(overrideRes.body.changed).toBe(1);
    expect(svc.getStatus(CYCLE_ID, CENTRE_A, 'SHIFT_1', appOk)).toBe('PRESENT');
    expect(svc.isSheetWithheld(CYCLE_ID, appOk)).toBe(false);

    // Closing with audited waiver succeeds despite remaining WRONG_CENTRE_SHIFT anomaly
    const waivedClose = await request(app)
      .post('/attendance/close-shift')
      .set('x-principal-id', 'controller-01')
      .send({
        examCycleId: CYCLE_ID,
        centreId: CENTRE_A,
        shiftId: 'SHIFT_1',
        waive: true,
        waiverReason: 'Wrong-centre candidate incident report logged #INC-99'
      });
    expect(waivedClose.status).toBe(200);
    expect(waivedClose.body.waived).toBe(true);
    expect(
      svc.getOutbox().some((e) => e.type === 'attendance.centre-shift.closed.v1')
    ).toBe(true);

    // Centre stats & /internal/invariants
    const statsRes = await request(app)
      .get('/attendance/stats')
      .query({ examCycleId: CYCLE_ID, centreId: CENTRE_A });
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.stats).toEqual([
      { centreId: CENTRE_A, shiftId: 'SHIFT_1', presentCount: 2, absentCount: 0 }
    ]);

    const invRes = await request(app).get('/internal/invariants');
    expect(invRes.status).toBe(200);
    expect(invRes.body.ok).toBe(true);
  });

  it('ATT-10 (property-based): any permutation of attendance sync events folds to the identical final state', () => {
    const baseMs = 1_765_000_000_000;
    const eventArb = fc.record({
      candidateIdx: fc.integer({ min: 1, max: 4 }),
      status: fc.constantFrom<'PRESENT' | 'ABSENT'>('PRESENT', 'ABSENT'),
      offsetMin: fc.integer({ min: 0, max: 5 }), // intentional collisions/ties
      centreSeq: fc.integer({ min: 1, max: 500 })
    });

    fc.assert(
      fc.property(
        fc.array(eventArb, { minLength: 1, maxLength: 25 }),
        fc.integer({ min: 1, max: 10000 }),
        (rawList, shuffleSeed) => {
          const events: RawAttendanceSyncEvent[] = rawList.map((r, i) => ({
            examCycleId: CYCLE_ID,
            centreId: CENTRE_A,
            shiftId: 'SHIFT_1',
            applicantId: `01950000-0000-7000-8000-00000000010${String(r.candidateIdx)}`,
            status: r.status,
            eventTime: new VirtualClock(baseMs + r.offsetMin * 60_000, { frozen: true }).nowIso(),
            centreSeq: i + 1 + r.centreSeq * 100
          }));

          // Deterministic Fisher-Yates permutation using shuffleSeed
          const permuted = [...events];
          let s = shuffleSeed;
          for (let i = permuted.length - 1; i > 0; i -= 1) {
            s = (s * 1664525 + 1013904223) >>> 0;
            const j = s % (i + 1);
            const tmp = permuted[i]!;
            permuted[i] = permuted[j]!;
            permuted[j] = tmp;
          }

          const svcA = new AttendanceService({ clock: new VirtualClock(baseMs, { frozen: true }) });
          const svcB = new AttendanceService({ clock: new VirtualClock(baseMs, { frozen: true }) });

          svcA.ingestSyncBatch(events, 'pb-a');
          svcB.ingestSyncBatch(permuted, 'pb-b');
          // Re-ingest duplicates in chunks
          svcB.ingestSyncBatch(events.slice(0, Math.ceil(events.length / 2)), 'pb-b-dup');

          for (let c = 1; c <= 4; c += 1) {
            const appId = `01950000-0000-7000-8000-00000000010${String(c)}`;
            expect(svcA.getStatus(CYCLE_ID, CENTRE_A, 'SHIFT_1', appId)).toBe(
              svcB.getStatus(CYCLE_ID, CENTRE_A, 'SHIFT_1', appId)
            );
          }
        }
      ),
      { numRuns: 50 }
    );
  });
});
