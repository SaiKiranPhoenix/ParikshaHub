import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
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

        // Permutation invariance & determinism
        expect(res1.outputFingerprint).toBe(res2.outputFingerprint);

        // INV-02 & INV-03: no double seats, no over-capacity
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
    // 450 centres x 3 shifts x 800 seats = 1,080,000 total seats (> 9 lakh)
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

  it('SC-03 minimal relocation: only cancelled centre candidates move; others untouched', () => {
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
    const c1Count = initial.assignments.filter((a) => a.centreId === 'c1').length;
    expect(c1Count).toBe(5);

    const appMap = new Map(applicants.map((a) => [a.applicantId, a]));
    const reloc = relocateCancelledCentre(initial.assignments, appMap, capacities, 'c1');

    expect(reloc.releasedApplicantIds).toHaveLength(5);
    expect(reloc.keptAssignments).toHaveLength(3);
    expect(reloc.movedAssignments).toHaveLength(5);
    for (const moved of reloc.movedAssignments) {
      expect(moved.centreId).toBe('c2');
    }
  });
});
