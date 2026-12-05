import type { Pool } from 'pg';
import type { Clock } from '@parikshahub/clock';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import {
  SHIFTS,
  allocateSeats,
  relocateCancelledCentre,
  type AllocationApplicantInput,
  type AllocationCoreResult,
  type CentreShiftCapacityInput,
  type SeatAssignmentOutput
} from './core.js';

export interface AllocationRunSummary {
  runId: string;
  examCycleId: string;
  inputFingerprint: string;
  outputFingerprint: string;
  status: 'COMPLETED';
  stats: AllocationCoreResult['stats'];
  createdAt: string;
}

export class AllocationService {
  private readonly applicants = new Map<string, AllocationApplicantInput>();
  private readonly capacities = new Map<string, CentreShiftCapacityInput>();
  private readonly runsByFingerprint = new Map<string, AllocationRunSummary>();
  private readonly runsById = new Map<string, AllocationRunSummary>();
  private currentAssignments: SeatAssignmentOutput[] = [];
  private currentRunId: string | null = null;
  private readonly emittedEvents: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      pool?: Pool;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getCurrentAssignments(): readonly SeatAssignmentOutput[] {
    return this.currentAssignments;
  }

  upsertEligibleApplicant(input: AllocationApplicantInput): void {
    this.applicants.set(input.applicantId, input);
  }

  upsertCentreCapacity(cap: CentreShiftCapacityInput): void {
    this.capacities.set(`${cap.centreId}:${cap.shiftId}`, cap);
  }

  registerCentreAllShifts(params: {
    centreId: string;
    centreCode: string;
    districtCode: string;
    seatsPerShift: number;
    groundSeats: number;
    scribeSlots: number;
  }): void {
    for (const shiftId of SHIFTS) {
      this.upsertCentreCapacity({
        centreId: params.centreId,
        centreCode: params.centreCode,
        districtCode: params.districtCode,
        shiftId,
        totalSeats: params.seatsPerShift,
        groundSeats: params.groundSeats,
        scribeSlots: params.scribeSlots
      });
    }
  }

  async triggerRun(
    params: { examCycleId: string; dryRun?: boolean },
    correlationId: string
  ): Promise<AllocationRunSummary> {
    const appList = Array.from(this.applicants.values());
    const capList = Array.from(this.capacities.values());
    const result = allocateSeats(appList, capList);

    if (!params.dryRun) {
      const existing = this.runsByFingerprint.get(
        `${params.examCycleId}:${result.inputFingerprint}`
      );
      if (existing) {
        return existing;
      }
    }

    const runId = newUuidV7(this.options.clock.nowMs());
    const createdAt = this.options.clock.nowIso();

    if (params.dryRun) {
      return {
        runId,
        examCycleId: params.examCycleId,
        inputFingerprint: result.inputFingerprint,
        outputFingerprint: result.outputFingerprint,
        status: 'COMPLETED',
        stats: result.stats,
        createdAt
      };
    }

    // Validate invariants before promotion (ALC-06)
    this.assertCoreResultValid(result, capList);

    const summary: AllocationRunSummary = {
      runId,
      examCycleId: params.examCycleId,
      inputFingerprint: result.inputFingerprint,
      outputFingerprint: result.outputFingerprint,
      status: 'COMPLETED',
      stats: result.stats,
      createdAt
    };

    const runCompletedEvt = buildEventEnvelope({
      type: 'allocation.run.completed.v1',
      producer: 'parikshahub_allocation_svc',
      aggregateId: runId,
      aggregateVersion: 1,
      correlationId,
      clock: this.options.clock,
      payload: {
        runId,
        examCycleId: params.examCycleId,
        inputFingerprint: result.inputFingerprint,
        outputFingerprint: result.outputFingerprint,
        assignedCount: result.stats.assignedCount,
        overflowCount: result.stats.overflowCount,
        unallocatedCount: result.stats.unallocatedCount,
        completedAt: createdAt
      }
    });

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO allocation_runs (
            id, exam_cycle_id, input_fingerprint, output_fingerprint, status,
            assigned_count, overflow_count, unallocated_count, is_current, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9::timestamptz)`,
          [
            runId,
            params.examCycleId,
            result.inputFingerprint,
            result.outputFingerprint,
            'COMPLETED',
            result.stats.assignedCount,
            result.stats.overflowCount,
            result.stats.unallocatedCount,
            createdAt
          ]
        );
        await enqueueOutboxEvent(client, runCompletedEvt);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    this.runsByFingerprint.set(`${params.examCycleId}:${result.inputFingerprint}`, summary);
    this.runsById.set(runId, summary);
    this.currentRunId = runId;
    this.currentAssignments = result.assignments;
    this.emittedEvents.push(runCompletedEvt);

    for (const a of result.assignments) {
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'allocation.seat.assigned.v1',
          producer: 'parikshahub_allocation_svc',
          aggregateId: a.applicantId,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            runId,
            examCycleId: params.examCycleId,
            applicantId: a.applicantId,
            applicationId: a.applicationId,
            rollNo: a.rollNo,
            centreId: a.centreId,
            centreCode: a.centreCode,
            districtCode: a.districtCode,
            shiftId: a.shiftId,
            seatId: newUuidV7(this.options.clock.nowMs()),
            seatNo: a.seatNo,
            seatClass: a.seatClass,
            overflow: a.overflow
          }
        })
      );
    }

    return summary;
  }

  cancelCentre(
    params: { examCycleId: string; centreId: string; reason: string },
    correlationId: string
  ) {
    if (!this.currentRunId) {
      throw new HttpProblemError({ status: 409, title: 'No Active Allocation Run' });
    }
    for (const cap of this.capacities.values()) {
      if (cap.centreId === params.centreId) {
        cap.cancelled = true;
      }
    }

    const reloc = relocateCancelledCentre(
      this.currentAssignments,
      this.applicants,
      Array.from(this.capacities.values()),
      params.centreId
    );
    this.currentAssignments = [...reloc.keptAssignments, ...reloc.movedAssignments];

    this.emittedEvents.push(
      buildEventEnvelope({
        type: 'allocation.centre.cancelled.v1',
        producer: 'parikshahub_allocation_svc',
        aggregateId: params.centreId,
        aggregateVersion: 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          examCycleId: params.examCycleId,
          centreId: params.centreId,
          runId: this.currentRunId,
          affectedApplicantIds: reloc.releasedApplicantIds,
          reason: params.reason,
          cancelledAt: this.options.clock.nowIso()
        }
      })
    );

    return {
      movedCount: reloc.movedAssignments.length,
      unallocatedCount: reloc.unallocated.length,
      keptCount: reloc.keptAssignments.length
    };
  }

  private assertCoreResultValid(
    result: AllocationCoreResult,
    capacities: readonly CentreShiftCapacityInput[]
  ): void {
    const capMap = new Map<string, number>();
    for (const c of capacities) {
      if (!c.cancelled) {
        capMap.set(`${c.centreId}:${c.shiftId}`, c.totalSeats);
      }
    }
    const usedMap = new Map<string, number>();
    const seenApplicants = new Set<string>();
    const seenSeats = new Set<string>();

    for (const a of result.assignments) {
      if (seenApplicants.has(a.applicantId)) {
        throw new Error(`INV-03 violation: duplicate assignment for applicant ${a.applicantId}`);
      }
      seenApplicants.add(a.applicantId);

      const seatKey = `${a.centreId}:${a.shiftId}:${a.seatNo}`;
      if (seenSeats.has(seatKey)) {
        throw new Error(`INV-02 violation: duplicate seat ${seatKey}`);
      }
      seenSeats.add(seatKey);

      const csKey = `${a.centreId}:${a.shiftId}`;
      const used = (usedMap.get(csKey) ?? 0) + 1;
      usedMap.set(csKey, used);
      const maxCap = capMap.get(csKey) ?? 0;
      if (used > maxCap) {
        throw new Error(`INV-02 violation: ${csKey} over capacity ${String(used)} > ${String(maxCap)}`);
      }
    }
  }

  checkInvariants() {
    const seenApplicants = new Set<string>();
    const seenSeats = new Set<string>();
    const usedMap = new Map<string, number>();

    let duplicateApplicant = false;
    let duplicateSeat = false;
    let capacityBreach = false;

    for (const a of this.currentAssignments) {
      if (seenApplicants.has(a.applicantId)) duplicateApplicant = true;
      seenApplicants.add(a.applicantId);

      const sk = `${a.centreId}:${a.shiftId}:${a.seatNo}`;
      if (seenSeats.has(sk)) duplicateSeat = true;
      seenSeats.add(sk);

      const csKey = `${a.centreId}:${a.shiftId}`;
      const used = (usedMap.get(csKey) ?? 0) + 1;
      usedMap.set(csKey, used);
      const cap = this.capacities.get(csKey)?.totalSeats ?? 0;
      if (used > cap) capacityBreach = true;
    }

    return {
      ok: !duplicateApplicant && !duplicateSeat && !capacityBreach,
      checks: [
        { name: 'no_candidate_double_seated', ok: !duplicateApplicant },
        { name: 'no_seat_double_booked', ok: !duplicateSeat },
        { name: 'no_centre_shift_over_capacity', ok: !capacityBreach }
      ]
    };
  }
}
