import { createHash } from 'node:crypto';

export type ShiftId = 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
export type SeatClass = 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE_ADJACENT';

export const SHIFTS: readonly ShiftId[] = ['SHIFT_1', 'SHIFT_2', 'SHIFT_3'];
export const ALLOCATION_ALGO_VERSION = 'alloc_v1';

export interface AllocationApplicantInput {
  applicantId: string;
  applicationId: string;
  rollNo: string;
  submittedSeq: number;
  districtPreferences: readonly [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export interface CentreShiftCapacityInput {
  centreId: string;
  centreCode: string;
  districtCode: string;
  shiftId: ShiftId;
  totalSeats: number;
  groundSeats: number;
  scribeSlots: number;
  cancelled?: boolean;
}

export interface SeatAssignmentOutput {
  applicantId: string;
  applicationId: string;
  rollNo: string;
  centreId: string;
  centreCode: string;
  districtCode: string;
  shiftId: ShiftId;
  seatNo: string;
  seatClass: SeatClass;
  overflow: boolean;
  preferenceMatched: 1 | 2 | 3 | 0; // 0 = overflow
}

export interface UnallocatedOutput {
  applicantId: string;
  reason: 'NO_CAPACITY_AVAILABLE';
}

export interface AllocationCoreResult {
  algorithmVersion: string;
  inputFingerprint: string;
  outputFingerprint: string;
  assignments: SeatAssignmentOutput[];
  unallocated: UnallocatedOutput[];
  stats: {
    totalApplicants: number;
    assignedCount: number;
    overflowCount: number;
    unallocatedCount: number;
    pref1Count: number;
    pref2Count: number;
    pref3Count: number;
    byShift: Record<ShiftId, number>;
  };
}

interface BucketState {
  centreId: string;
  centreCode: string;
  districtCode: string;
  shiftId: ShiftId;
  shiftIdx: number;
  totalCap: number;
  scribeCap: number;
  groundCap: number;
  standardCap: number;
  usedScribe: number;
  usedGround: number;
  usedStandard: number;
}

export function computeInputFingerprint(
  sortedApplicants: readonly AllocationApplicantInput[],
  sortedCapacities: readonly CentreShiftCapacityInput[]
): string {
  const hash = createHash('sha256');
  hash.update(ALLOCATION_ALGO_VERSION);
  for (const c of sortedCapacities) {
    hash.update(
      `|C:${c.centreId}:${c.shiftId}:${String(c.totalSeats)}:${String(c.groundSeats)}:${String(c.scribeSlots)}:${c.cancelled ? '1' : '0'}`
    );
  }
  for (const a of sortedApplicants) {
    hash.update(
      `|A:${a.applicantId}:${String(a.submittedSeq)}:${a.districtPreferences.join(',')}:${a.needsGroundFloor ? '1' : '0'}:${a.needsScribe ? '1' : '0'}`
    );
  }
  return hash.digest('hex');
}

export function computeOutputFingerprint(
  assignments: readonly SeatAssignmentOutput[],
  unallocated: readonly UnallocatedOutput[]
): string {
  const hash = createHash('sha256');
  const sortedAssign = [...assignments].sort((a, b) =>
    a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0
  );
  for (const a of sortedAssign) {
    hash.update(
      `|S:${a.applicantId}:${a.centreId}:${a.shiftId}:${a.seatNo}:${a.seatClass}:${a.overflow ? '1' : '0'}`
    );
  }
  const sortedUnalloc = [...unallocated].sort((a, b) =>
    a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0
  );
  for (const u of sortedUnalloc) {
    hash.update(`|U:${u.applicantId}:${u.reason}`);
  }
  return hash.digest('hex');
}

function buildBuckets(capacities: readonly CentreShiftCapacityInput[]) {
  const sortedCaps = [...capacities]
    .filter((c) => !c.cancelled)
    .sort((a, b) => {
      if (a.districtCode !== b.districtCode) return a.districtCode < b.districtCode ? -1 : 1;
      if (a.centreCode !== b.centreCode) return a.centreCode < b.centreCode ? -1 : 1;
      return a.shiftId < b.shiftId ? -1 : a.shiftId > b.shiftId ? 1 : 0;
    });

  // district -> [buckets for SHIFT_1, buckets for SHIFT_2, buckets for SHIFT_3]
  const byDistrictShift = new Map<string, [BucketState[], BucketState[], BucketState[]]>();
  // Cursor indices per district-shift for O(1) amortized seat lookup across 9L scale
  const cursors = new Map<string, [number, number, number]>();
  const districtShiftUsed = new Map<string, [number, number, number]>();
  const allDistrictsSet = new Set<string>();

  for (const cap of sortedCaps) {
    const shiftIdx: 0 | 1 | 2 = cap.shiftId === 'SHIFT_1' ? 0 : cap.shiftId === 'SHIFT_2' ? 1 : 2;
    const scribeCap = Math.min(cap.scribeSlots, cap.totalSeats);
    const groundCap = Math.min(cap.groundSeats, Math.max(0, cap.totalSeats - scribeCap));
    const standardCap = Math.max(0, cap.totalSeats - scribeCap - groundCap);

    const bucket: BucketState = {
      centreId: cap.centreId,
      centreCode: cap.centreCode,
      districtCode: cap.districtCode,
      shiftId: cap.shiftId,
      shiftIdx,
      totalCap: cap.totalSeats,
      scribeCap,
      groundCap,
      standardCap,
      usedScribe: 0,
      usedGround: 0,
      usedStandard: 0
    };

    allDistrictsSet.add(cap.districtCode);
    let arr = byDistrictShift.get(cap.districtCode);
    if (!arr) {
      arr = [[], [], []];
      byDistrictShift.set(cap.districtCode, arr);
      cursors.set(cap.districtCode, [0, 0, 0]);
      districtShiftUsed.set(cap.districtCode, [0, 0, 0]);
    }
    arr[shiftIdx].push(bucket);
  }

  const sortedDistricts = Array.from(allDistrictsSet).sort();
  return { sortedCaps, byDistrictShift, cursors, districtShiftUsed, sortedDistricts };
}

function tryAllocateInDistrict(
  districtCode: string,
  mode: 'SCRIBE' | 'GROUND' | 'ANY',
  byDistrictShift: Map<string, [BucketState[], BucketState[], BucketState[]]>,
  cursors: Map<string, [number, number, number]>,
  districtShiftUsed: Map<string, [number, number, number]>
): { bucket: BucketState; seatNo: string; seatClass: SeatClass } | null {
  const shiftLists = byDistrictShift.get(districtCode);
  const usedCounts = districtShiftUsed.get(districtCode);
  if (!shiftLists || !usedCounts) return null;

  // Balance shifts round-robin within district
  const shiftOrder = [0, 1, 2].sort((a, b) => {
    const diff = (usedCounts[a] ?? 0) - (usedCounts[b] ?? 0);
    return diff !== 0 ? diff : a - b;
  });

  for (const sIdx of shiftOrder) {
    const list = shiftLists[sIdx];
    if (!list || list.length === 0) continue;

    if (mode === 'ANY') {
      const distCursors = cursors.get(districtCode);
      let cursor = distCursors?.[sIdx] ?? 0;
      while (cursor < list.length) {
        const b = list[cursor];
        if (!b) break;
        const totalUsed = b.usedStandard + b.usedGround + b.usedScribe;
        if (totalUsed < b.totalCap) {
          let seatClass: SeatClass;
          if (b.usedStandard < b.standardCap) {
            b.usedStandard += 1;
            seatClass = 'STANDARD';
          } else if (b.usedGround < b.groundCap) {
            b.usedGround += 1;
            seatClass = 'GROUND_FLOOR';
          } else {
            b.usedScribe += 1;
            seatClass = 'SCRIBE_ADJACENT';
          }
          const seatOrdinal = b.usedStandard + b.usedGround + b.usedScribe;
          usedCounts[sIdx] = (usedCounts[sIdx] ?? 0) + 1;
          if (distCursors) distCursors[sIdx] = cursor;
          return {
            bucket: b,
            seatNo: `${b.shiftId}-S${String(seatOrdinal).padStart(4, '0')}`,
            seatClass
          };
        }
        cursor += 1;
      }
      if (distCursors) distCursors[sIdx] = cursor;
    } else {
      for (const b of list) {
        if (mode === 'SCRIBE' && b.usedScribe < b.scribeCap) {
          b.usedScribe += 1;
          const seatOrdinal = b.usedStandard + b.usedGround + b.usedScribe;
          usedCounts[sIdx] = (usedCounts[sIdx] ?? 0) + 1;
          return {
            bucket: b,
            seatNo: `${b.shiftId}-SC${String(seatOrdinal).padStart(4, '0')}`,
            seatClass: 'SCRIBE_ADJACENT'
          };
        }
        if (mode === 'GROUND' && b.usedGround < b.groundCap) {
          b.usedGround += 1;
          const seatOrdinal = b.usedStandard + b.usedGround + b.usedScribe;
          usedCounts[sIdx] = (usedCounts[sIdx] ?? 0) + 1;
          return {
            bucket: b,
            seatNo: `${b.shiftId}-GF${String(seatOrdinal).padStart(4, '0')}`,
            seatClass: 'GROUND_FLOOR'
          };
        }
      }
    }
  }
  return null;
}

/**
 * Pure deterministic seat allocation core (D-04, D-05, D-07).
 * Phase 1: Accessibility candidates (scribe / ground floor) in (submittedSeq, applicantId) order.
 * Phase 2: Standard candidates in (submittedSeq, applicantId) order across preferences 1->2->3 + overflow.
 */
export function allocateSeats(
  applicants: readonly AllocationApplicantInput[],
  capacities: readonly CentreShiftCapacityInput[],
  districtDistanceOrder?: ReadonlyMap<string, readonly string[]>
): AllocationCoreResult {
  const sortedApplicants = [...applicants].sort((a, b) => {
    if (a.submittedSeq !== b.submittedSeq) return a.submittedSeq - b.submittedSeq;
    return a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0;
  });

  const { sortedCaps, byDistrictShift, cursors, districtShiftUsed, sortedDistricts } =
    buildBuckets(capacities);

  const inputFingerprint = computeInputFingerprint(sortedApplicants, sortedCaps);
  const assignments: SeatAssignmentOutput[] = [];
  const unallocated: UnallocatedOutput[] = [];

  const phase1: AllocationApplicantInput[] = [];
  const phase2: AllocationApplicantInput[] = [];
  for (const app of sortedApplicants) {
    if (app.needsScribe || app.needsGroundFloor) {
      phase1.push(app);
    } else {
      phase2.push(app);
    }
  }

  let overflowCount = 0;
  let pref1Count = 0;
  let pref2Count = 0;
  let pref3Count = 0;
  const byShift: Record<ShiftId, number> = { SHIFT_1: 0, SHIFT_2: 0, SHIFT_3: 0 };

  const placeApplicant = (app: AllocationApplicantInput, preferredMode: 'SCRIBE' | 'GROUND' | 'ANY') => {
    // Try preferences 1 -> 2 -> 3
    for (let p = 0; p < 3; p++) {
      const dist = app.districtPreferences[p];
      if (!dist) continue;
      const hit = tryAllocateInDistrict(dist, preferredMode, byDistrictShift, cursors, districtShiftUsed);
      if (hit) {
        const prefNum = (p + 1) as 1 | 2 | 3;
        if (prefNum === 1) pref1Count += 1;
        else if (prefNum === 2) pref2Count += 1;
        else pref3Count += 1;
        byShift[hit.bucket.shiftId] += 1;
        assignments.push({
          applicantId: app.applicantId,
          applicationId: app.applicationId,
          rollNo: app.rollNo,
          centreId: hit.bucket.centreId,
          centreCode: hit.bucket.centreCode,
          districtCode: hit.bucket.districtCode,
          shiftId: hit.bucket.shiftId,
          seatNo: hit.seatNo,
          seatClass: hit.seatClass,
          overflow: false,
          preferenceMatched: prefNum
        });
        return true;
      }
    }

    // Overflow pass across remaining districts (nearest first if provided, else sorted code order)
    const tried = new Set(app.districtPreferences);
    const neighbors = districtDistanceOrder?.get(app.districtPreferences[0]) ?? sortedDistricts;
    const overflowOrder = [...neighbors, ...sortedDistricts];
    for (const dist of overflowOrder) {
      if (tried.has(dist)) continue;
      tried.add(dist);
      const hit = tryAllocateInDistrict(dist, preferredMode, byDistrictShift, cursors, districtShiftUsed);
      if (hit) {
        overflowCount += 1;
        byShift[hit.bucket.shiftId] += 1;
        assignments.push({
          applicantId: app.applicantId,
          applicationId: app.applicationId,
          rollNo: app.rollNo,
          centreId: hit.bucket.centreId,
          centreCode: hit.bucket.centreCode,
          districtCode: hit.bucket.districtCode,
          shiftId: hit.bucket.shiftId,
          seatNo: hit.seatNo,
          seatClass: hit.seatClass,
          overflow: true,
          preferenceMatched: 0
        });
        return true;
      }
    }
    return false;
  };

  for (const app of phase1) {
    const mode = app.needsScribe ? 'SCRIBE' : 'GROUND';
    let placed = placeApplicant(app, mode);
    if (!placed && app.needsScribe) {
      // Fallback to ground-floor seat if scribe slots exhausted
      placed = placeApplicant(app, 'GROUND');
    }
    if (!placed) {
      placed = placeApplicant(app, 'ANY');
    }
    if (!placed) {
      unallocated.push({ applicantId: app.applicantId, reason: 'NO_CAPACITY_AVAILABLE' });
    }
  }

  for (const app of phase2) {
    const placed = placeApplicant(app, 'ANY');
    if (!placed) {
      unallocated.push({ applicantId: app.applicantId, reason: 'NO_CAPACITY_AVAILABLE' });
    }
  }

  const outputFingerprint = computeOutputFingerprint(assignments, unallocated);

  return {
    algorithmVersion: ALLOCATION_ALGO_VERSION,
    inputFingerprint,
    outputFingerprint,
    assignments,
    unallocated,
    stats: {
      totalApplicants: sortedApplicants.length,
      assignedCount: assignments.length,
      overflowCount,
      unallocatedCount: unallocated.length,
      pref1Count,
      pref2Count,
      pref3Count,
      byShift
    }
  };
}

/**
 * D-06 / SC-03: Minimal relocation when a centre cancels.
 * Untouched candidates keep their exact seats; only candidates in cancelledCentreId are re-placed.
 */
export function relocateCancelledCentre(
  existingAssignments: readonly SeatAssignmentOutput[],
  applicantsById: ReadonlyMap<string, AllocationApplicantInput>,
  capacities: readonly CentreShiftCapacityInput[],
  cancelledCentreId: string
): {
  keptAssignments: SeatAssignmentOutput[];
  movedAssignments: SeatAssignmentOutput[];
  unallocated: UnallocatedOutput[];
  releasedApplicantIds: string[];
} {
  const keptAssignments: SeatAssignmentOutput[] = [];
  const displacedApplicants: AllocationApplicantInput[] = [];
  const releasedApplicantIds: string[] = [];

  // Track capacity already occupied by untouched candidates
  const occupiedByCentreShift = new Map<string, { std: number; gf: number; scr: number }>();

  for (const a of existingAssignments) {
    if (a.centreId === cancelledCentreId) {
      releasedApplicantIds.push(a.applicantId);
      const app = applicantsById.get(a.applicantId);
      if (app) displacedApplicants.push(app);
    } else {
      keptAssignments.push(a);
      const key = `${a.centreId}:${a.shiftId}`;
      const occ = occupiedByCentreShift.get(key) ?? { std: 0, gf: 0, scr: 0 };
      if (a.seatClass === 'SCRIBE_ADJACENT') occ.scr += 1;
      else if (a.seatClass === 'GROUND_FLOOR') occ.gf += 1;
      else occ.std += 1;
      occupiedByCentreShift.set(key, occ);
    }
  }

  const remainingCapacities: CentreShiftCapacityInput[] = capacities
    .filter((c) => c.centreId !== cancelledCentreId && !c.cancelled)
    .map((c) => {
      const occ = occupiedByCentreShift.get(`${c.centreId}:${c.shiftId}`) ?? {
        std: 0,
        gf: 0,
        scr: 0
      };
      const usedTotal = occ.std + occ.gf + occ.scr;
      return {
        ...c,
        totalSeats: Math.max(0, c.totalSeats - usedTotal),
        groundSeats: Math.max(0, c.groundSeats - occ.gf),
        scribeSlots: Math.max(0, c.scribeSlots - occ.scr)
      };
    });

  const relocated = allocateSeats(displacedApplicants, remainingCapacities);
  return {
    keptAssignments,
    movedAssignments: relocated.assignments,
    unallocated: relocated.unallocated,
    releasedApplicantIds
  };
}
