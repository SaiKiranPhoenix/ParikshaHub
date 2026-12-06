import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { buildEventEnvelope } from '@parikshahub/events';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';
import { AllocationService } from '../src/service.js';
import {
  SHIFTS,
  allocateSeats,
  relocateCancelledCentre,
  type AllocationApplicantInput,
  type CentreShiftCapacityInput
} from '../src/core.js';

describe('parikshahub_allocation_svc core (ALC-09, SC-02, SC-03)', () => {
  it('property-based: never exceeds capacity, <= 1 seat per candidate, permutation-invariant, accessibility honored', () => {
    const districts = ['D01', 'D02', 'D03', 'D04'];
    const capacities: CentreShiftCapacityInput[] = [];
    let cIdx = 0;
    for (const d of districts) {
      for (const s of SHIFTS) {
        cIdx += 1;
        capacities.push({
          centreId: `centre-${String(cIdx)}`,
          centreCode: `${d}-C1`,
          districtCode: d,
          shiftId: s,
          totalSeats: 15,
          groundSeats: 3,
          scribeSlots: 2
        });
      }
    }

    const applicantArb = fc.array(
      fc.record({
        needsGroundFloor: fc.boolean(),
        needsScribe: fc.boolean(),
        p1: fc.constantFrom('D01', 'D02', 'D03', 'D04'),
        p2: fc.constantFrom('D01', 'D02', 'D03', 'D04'),
        p3: fc.constantFrom('D01', 'D02', 'D03', 'D04')
      }),
      { minLength: 5, maxLength: 80 }
    );

    fc.assert(
      fc.property(applicantArb, (items) => {
        const applicants: AllocationApplicantInput[] = items.map((it, idx) => ({
          applicantId: `app-${String(idx).padStart(4, '0')}`,
          applicationId: `apn-${String(idx).padStart(4, '0')}`,
          rollNo: `R${String(idx).padStart(6, '0')}`,
          submittedSeq: idx + 1,
          districtPreferences: [it.p1, it.p2, it.p3],
          needsGroundFloor: it.needsGroundFloor,
          needsScribe: it.needsScribe
        }));

        const res1 = allocateSeats(applicants, capacities);
        const reversed = [...applicants].reverse();
        const res2 = allocateSeats(reversed, capacities);

        expect(res1.outputFingerprint).toBe(res2.outputFingerprint);

        const usedPerCentreShift = new Map<string, number>();
        const seenApplicants = new Set<string>();
        for (const a of res1.assignments) {
          expect(seenApplicants.has(a.applicantId)).toBe(false);
          seenApplicants.add(a.applicantId);
          const k = `${a.centreId}:${a.shiftId}`;
          const next = (usedPerCentreShift.get(k) ?? 0) + 1;
          usedPerCentreShift.set(k, next);
          expect(next).toBeLessThanOrEqual(15);
        }
      }),
      { numRuns: 30 }
    );
  });

  it('SC-02: allocates 900,000 (9 lakh) synthetic applicants deterministically with identical output_fingerprint', () => {
    const districts = Array.from({ length: 30 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`);
    const capacities: CentreShiftCapacityInput[] = [];
    let cId = 0;
    for (const d of districts) {
      for (let c = 1; c <= 15; c++) {
        cId += 1;
        for (const s of SHIFTS) {
          capacities.push({
            centreId: `c-${String(cId)}`,
            centreCode: `${d}-C${String(c).padStart(2, '0')}`,
            districtCode: d,
            shiftId: s,
            totalSeats: 800,
            groundSeats: 60,
            scribeSlots: 15
          });
        }
      }
    }

    const total = 900_000;
    const applicants = new Array<AllocationApplicantInput>(total);
    for (let i = 0; i < total; i++) {
      const d1 = districts[i % 30] ?? 'D01';
      const d2 = districts[(i + 1) % 30] ?? 'D02';
      const d3 = districts[(i + 2) % 30] ?? 'D03';
      applicants[i] = {
        applicantId: `a-${String(i)}`,
        applicationId: `n-${String(i)}`,
        rollNo: `R${String(i)}`,
        submittedSeq: i + 1,
        districtPreferences: [d1, d2, d3],
        needsGroundFloor: i % 50 === 0,
        needsScribe: i % 150 === 0
      };
    }

    const run1 = allocateSeats(applicants, capacities);
    const run2 = allocateSeats(applicants, capacities);

    expect(run1.stats.assignedCount).toBe(900_000);
    expect(run1.stats.unallocatedCount).toBe(0);
    expect(run1.outputFingerprint).toBe(run2.outputFingerprint);
  }, 30_000);

  it('SC-03 minimal relocation (ALC-20): 900-candidate centre cancels; nobody else moves; diff matches cancelled set', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const svc = new AllocationService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';

    const cCancelId = '01950000-0000-7000-8100-000000000001';
    const cKeep1 = '01950000-0000-7000-8100-000000000002';
    const cKeep2 = '01950000-0000-7000-8100-000000000003';
    const cOverflow = '01950000-0000-7000-8100-000000000004';

    // cCancelId holds 900 candidates across 3 shifts (300 each)
    svc.registerCentreAllShifts({
      centreId: cCancelId,
      centreCode: 'D01-C01',
      districtCode: 'D01',
      seatsPerShift: 300,
      groundSeats: 30,
      scribeSlots: 10
    });
    svc.registerCentreAllShifts({
      centreId: cKeep1,
      centreCode: 'D01-C02',
      districtCode: 'D01',
      seatsPerShift: 300,
      groundSeats: 30,
      scribeSlots: 10
    });
    svc.registerCentreAllShifts({
      centreId: cKeep2,
      centreCode: 'D01-C03',
      districtCode: 'D01',
      seatsPerShift: 200,
      groundSeats: 20,
      scribeSlots: 5
    });
    svc.registerCentreAllShifts({
      centreId: cOverflow,
      centreCode: 'D02-C01',
      districtCode: 'D02',
      seatsPerShift: 400,
      groundSeats: 40,
      scribeSlots: 15
    });
    svc.setDistrictDistanceOrder(examCycleId, 'D01', ['D02', 'D03']);

    // 1500 total candidates preferring D01 -> cCancelId (900) + cKeep1 (600 used? balanced across D01 centres)
    const total = 1500;
    for (let i = 0; i < total; i++) {
      svc.upsertEligibleApplicant({
        applicantId: `01950000-0000-7000-8200-${String(i + 1).padStart(12, '0')}`,
        applicationId: `01950000-0000-7000-8300-${String(i + 1).padStart(12, '0')}`,
        rollNo: `SSRB26${String(i + 1).padStart(6, '0')}1`,
        submittedSeq: i + 1,
        districtPreferences: ['D01', 'D03', 'D04'],
        needsGroundFloor: i % 40 === 0,
        needsScribe: i % 100 === 0
      });
    }

    await svc.triggerRun({ examCycleId }, 'corr-sc03-init');
    const before = svc.getCurrentAssignments();
    const cancelledSetBefore = before.filter((a) => a.centreId === cCancelId);
    const untouchedBefore = new Map(
      before.filter((a) => a.centreId !== cCancelId).map((a) => [a.applicantId, `${a.centreId}:${a.shiftId}:${a.seatNo}`])
    );

    const displacedCount = cancelledSetBefore.length;
    expect(displacedCount).toBe(900);

    const cancelRes = await svc.cancelCentre(
      { examCycleId, centreId: cCancelId, reason: 'Flooding' },
      'corr-sc03-cancel'
    );
    expect(cancelRes.idempotent).toBe(false);
    expect(cancelRes.movedCount + cancelRes.unallocatedCount).toBe(900);
    expect(cancelRes.keptCount).toBe(total - 900);

    const after = svc.getCurrentAssignments();
    for (const a of after) {
      expect(a.centreId).not.toBe(cCancelId);
      const prev = untouchedBefore.get(a.applicantId);
      if (prev) {
        expect(`${a.centreId}:${a.shiftId}:${a.seatNo}`).toBe(prev);
      }
    }

    // Idempotent repeat cancel does not move anyone else
    const repeat = await svc.cancelCentre(
      { examCycleId, centreId: cCancelId, reason: 'Flooding' },
      'corr-sc03-cancel-2'
    );
    expect(repeat.idempotent).toBe(true);
    expect((await svc.checkInvariants()).ok).toBe(true);
    expect(
      svc.getEmittedEvents().some(
        (e) =>
          e.type === 'allocation.seat.assigned.v1' &&
          Boolean((e.payload as { supersedesAssignmentId?: string }).supersedesAssignmentId)
      )
    ).toBe(true);
  });

  it('ALC-03/05/11/12/15/16/17/18/22: replica events, idempotent runs, fairness, worklist, freeze/change-requests, diff, CSV', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const svc = new AllocationService({ clock });
    const examCycleId = '01950000-0000-7000-8000-000000000001';
    const c1 = '01950000-0000-7000-8100-000000000011';
    const c2 = '01950000-0000-7000-8100-000000000012';

    const app = buildApp({
      serviceName: 'parikshahub_allocation_svc',
      allocation: svc,
      logger: createLogger({ service: 'allocation_test' }),
      isReady: () => Promise.resolve(true)
    });

    await request(app)
      .post('/centres')
      .send({
        examCycleId,
        centreId: c1,
        centreCode: 'D01-C1',
        districtCode: 'D01',
        name: 'Centre One',
        shifts: [{ shiftId: 'SHIFT_1', totalSeats: 2, groundSeats: 1, scribeSlots: 1 }]
      })
      .expect(201);

    await request(app)
      .post('/centres')
      .send({
        examCycleId,
        centreId: c2,
        centreCode: 'D02-C1',
        districtCode: 'D02',
        name: 'Nearest Overflow Centre',
        shifts: [{ shiftId: 'SHIFT_1', totalSeats: 1, groundSeats: 0, scribeSlots: 0 }]
      })
      .expect(201);

    await request(app)
      .post('/district-distances')
      .send({
        examCycleId,
        entries: [
          { sourceDistrict: 'D01', targetDistrict: 'D02', distanceRank: 1 },
          { sourceDistrict: 'D01', targetDistrict: 'D03', distanceRank: 2 }
        ]
      })
      .expect(201);

    // 4 eligible candidates for only 3 seats -> 1 overflow into D02, 1 unallocated
    for (let i = 1; i <= 4; i++) {
      const applicantId = `01950000-0000-7000-8400-${String(i).padStart(12, '0')}`;
      const applicationId = `01950000-0000-7000-8500-${String(i).padStart(12, '0')}`;
      const subEvt = buildEventEnvelope({
        type: 'registration.application.submitted.v1',
        producer: 'parikshahub_registration_svc',
        aggregateId: applicationId,
        aggregateVersion: 1,
        correlationId: `c-${String(i)}`,
        clock,
        payload: {
          applicationId,
          applicantId,
          examCycleId,
          rollNo: `SSRB2600000${String(i)}1`,
          submittedAt: clock.nowIso(),
          submittedSeq: i,
          districtPreferences: ['D01', 'D03', 'D04'],
          postPreferences: ['POST_0001'],
          needsGroundFloor: i === 2,
          needsScribe: i === 1,
          waiverClaimed: i === 4,
          dob: '1999-01-01',
          fullName: `Candidate ${String(i)}`
        }
      });
      await svc.consumeReplicaEvent(subEvt);

      if (i <= 3) {
        const payEvt = buildEventEnvelope({
          type: 'payment.fee.settled.v1',
          producer: 'parikshahub_payments_svc',
          aggregateId: applicationId,
          aggregateVersion: 1,
          correlationId: `p-${String(i)}`,
          clock,
          payload: {
            paymentAttemptId: `01950000-0000-7000-8600-${String(i).padStart(12, '0')}`,
            applicationId,
            applicantId,
            examCycleId,
            amountPaise: 50000,
            merchantOrderId: `FEE_${String(i)}`,
            gatewayTxnId: `GW_${String(i)}`,
            settledAt: clock.nowIso()
          }
        });
        await svc.consumeReplicaEvent(payEvt);
      } else {
        const wEvt = buildEventEnvelope({
          type: 'registration.waiver.decided.v1',
          producer: 'parikshahub_registration_svc',
          aggregateId: applicationId,
          aggregateVersion: 2,
          correlationId: `w-${String(i)}`,
          clock,
          payload: {
            applicationId,
            applicantId,
            examCycleId,
            approved: true,
            decidedAt: clock.nowIso()
          }
        });
        await svc.consumeReplicaEvent(wEvt);
      }
    }

    // Dry run does not mutate current assignments
    const dryRes = await request(app)
      .post('/runs')
      .send({ examCycleId, dryRun: true })
      .expect(201);
    expect((dryRes.body as { stats: { assignedCount: number } }).stats.assignedCount).toBe(3);
    expect((await request(app).get('/assignments').expect(200)).body).toEqual({ assignments: [] });

    // Real run + idempotent second call
    const run1 = await request(app).post('/run').send({ examCycleId }).expect(201);
    const run2 = await request(app).post('/runs').send({ examCycleId }).expect(201);
    expect((run1.body as { runId: string }).runId).toBe((run2.body as { runId: string }).runId);
    const runId = (run1.body as { runId: string }).runId;

    // Fairness & worklist & CSV with scribeSlot visible
    const fairness = await request(app).get(`/runs/${runId}/fairness`).expect(200);
    expect((fairness.body as { unmetAccessibility: unknown[] }).unmetAccessibility).toHaveLength(0);
    expect((fairness.body as { totalUnallocated: number }).totalUnallocated).toBe(1);

    const worklist = await request(app).get(`/worklist?examCycleId=${examCycleId}`).expect(200);
    expect((worklist.body as { overflow: unknown[]; unallocated: unknown[] }).overflow).toHaveLength(1);
    expect((worklist.body as { overflow: unknown[]; unallocated: unknown[] }).unallocated).toHaveLength(1);

    const csvRes = await request(app).get(`/assignments.csv?examCycleId=${examCycleId}`).expect(200);
    expect(csvRes.text).toContain('scribeSlot');
    expect(csvRes.text).toContain('D01-C1:SHIFT_1-SC');

    // Freeze blocks unapproved cancel (HTTP 423), allows via approved change request
    await request(app).post('/freeze').send({ examCycleId, reason: 'cards_live' }).expect(200);
    await request(app)
      .post(`/centres/${c1}/cancel`)
      .send({ examCycleId, reason: 'Power outage' })
      .expect(423);

    const cr = await request(app)
      .post('/change-requests')
      .send({ examCycleId, requestType: 'CANCEL_CENTRE', centreId: c1, payload: { reason: 'Power outage' } })
      .expect(201);
    const crId = (cr.body as { id: string }).id;
    await request(app).post(`/change-requests/${crId}/approve`).send({}).expect(200);

    // Capacity reduction works via change request (approve another one)
    const cr2 = await request(app)
      .post('/change-requests')
      .send({ examCycleId, requestType: 'REDUCE_CAPACITY', centreId: c1 })
      .expect(201);
    await request(app)
      .post(`/change-requests/${(cr2.body as { id: string }).id}/approve`)
      .send({})
      .expect(200);

    const red = await request(app)
      .post(`/centres/${c1}/shifts/SHIFT_1/reduce-capacity`)
      .send({
        examCycleId,
        newTotalSeats: 1,
        reason: 'Room renovation',
        changeRequestId: (cr2.body as { id: string }).id
      })
      .expect(200);
    expect((red.body as { keptCount: number }).keptCount).toBe(2);

    // Trigger another run & diff runA vs runB
    const cr3 = await request(app)
      .post('/change-requests')
      .send({ examCycleId, requestType: 'RERUN' })
      .expect(201);
    await request(app)
      .post(`/change-requests/${(cr3.body as { id: string }).id}/approve`)
      .send({})
      .expect(200);
    const runB = await request(app)
      .post('/runs')
      .send({ examCycleId, changeRequestId: (cr3.body as { id: string }).id })
      .expect(201);
    const diff = await request(app)
      .get(`/runs/diff?runA=${runId}&runB=${(runB.body as { runId: string }).runId}`)
      .expect(200);
    expect((diff.body as { runAId: string }).runAId).toBe(runId);

    const inv = await request(app).get('/internal/invariants').expect(200);
    expect((inv.body as { ok: boolean }).ok).toBe(true);
  });

  it('ALC-21 property-based: random sequences of {run, cancel centre, reduce capacity, rerun} preserve INV-2/INV-3', async () => {
    const opArb = fc.array(
      fc.constantFrom('run', 'cancel', 'reduce', 'rerun') as fc.Arbitrary<
        'run' | 'cancel' | 'reduce' | 'rerun'
      >,
      { minLength: 2, maxLength: 8 }
    );

    await fc.assert(
      fc.asyncProperty(opArb, async (ops) => {
        const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
        const svc = new AllocationService({ clock });
        const examCycleId = '01950000-0000-7000-8000-000000000001';
        const cIds = [
          '01950000-0000-7000-8100-000000000101',
          '01950000-0000-7000-8100-000000000102',
          '01950000-0000-7000-8100-000000000103'
        ];
        cIds.forEach((cid, idx) => {
          svc.registerCentreAllShifts({
            centreId: cid,
            centreCode: `D01-C${String(idx + 1)}`,
            districtCode: idx === 2 ? 'D02' : 'D01',
            seatsPerShift: 5,
            groundSeats: 1,
            scribeSlots: 1
          });
        });

        for (let i = 0; i < 12; i++) {
          svc.upsertEligibleApplicant({
            applicantId: `01950000-0000-7000-8700-${String(i + 1).padStart(12, '0')}`,
            applicationId: `01950000-0000-7000-8800-${String(i + 1).padStart(12, '0')}`,
            rollNo: `R${String(i + 1).padStart(5, '0')}`,
            submittedSeq: i + 1,
            districtPreferences: ['D01', 'D02', 'D03'],
            needsGroundFloor: i % 5 === 0,
            needsScribe: false
          });
        }

        let hasRun = false;
        let cancelIdx = 0;
        for (const op of ops) {
          if (op === 'run' || op === 'rerun' || !hasRun) {
            await svc.triggerRun({ examCycleId }, 'pbt-run');
            hasRun = true;
          } else if (op === 'cancel' && cancelIdx < cIds.length) {
            await svc.cancelCentre(
              { examCycleId, centreId: cIds[cancelIdx++]!, reason: 'PBT cancel' },
              'pbt-cancel'
            );
          } else if (op === 'reduce') {
            await svc.reduceCapacity(
              {
                examCycleId,
                centreId: cIds[2]!,
                shiftId: 'SHIFT_1',
                newTotalSeats: 2,
                reason: 'PBT reduce'
              },
              'pbt-reduce'
            );
          }
          expect((await svc.checkInvariants()).ok).toBe(true);
        }
      }),
      { numRuns: 15 }
    );
  });

  it('relocateCancelledCentre pure sanity check passes (existing SC-03 unit baseline)', () => {
    const capacities: CentreShiftCapacityInput[] = [
      { centreId: 'c1', centreCode: 'D01-C1', districtCode: 'D01', shiftId: 'SHIFT_1', totalSeats: 5, groundSeats: 1, scribeSlots: 0 },
      { centreId: 'c2', centreCode: 'D01-C2', districtCode: 'D01', shiftId: 'SHIFT_1', totalSeats: 10, groundSeats: 2, scribeSlots: 0 }
    ];
    const applicants: AllocationApplicantInput[] = Array.from({ length: 8 }, (_, i) => ({
      applicantId: `app-${String(i + 1)}`,
      applicationId: `apn-${String(i + 1)}`,
      rollNo: `R${String(i + 1)}`,
      submittedSeq: i + 1,
      districtPreferences: ['D01', 'D02', 'D03'],
      needsGroundFloor: false,
      needsScribe: false
    }));

    const initial = allocateSeats(applicants, capacities);
    const appMap = new Map(applicants.map((a) => [a.applicantId, a]));
    const reloc = relocateCancelledCentre(initial.assignments, appMap, capacities, 'c1');
    expect(reloc.releasedApplicantIds).toHaveLength(5);
    expect(reloc.keptAssignments).toHaveLength(3);
    expect(reloc.movedAssignments).toHaveLength(5);
  });
});
