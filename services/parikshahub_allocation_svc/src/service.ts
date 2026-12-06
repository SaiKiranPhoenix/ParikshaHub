import type { Pool, PoolClient } from 'pg';
import type { Clock } from '@parikshahub/clock';
import {
  EventEnvelopeSchema,
  buildEventEnvelope,
  type EventEnvelope
} from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { consumeIdempotently } from '@parikshahub/inbox';
import { enqueueOutboxEvent } from '@parikshahub/outbox';
import {
  ALLOCATION_ALGO_VERSION,
  SHIFTS,
  allocateSeats,
  computeFairnessReport,
  computeRunDiff,
  reduceCentreShiftCapacity,
  relocateCancelledCentre,
  type AllocationApplicantInput,
  type AllocationCoreResult,
  type CentreShiftCapacityInput,
  type FairnessReport,
  type RunDiffResult,
  type SeatAssignmentOutput,
  type ShiftId,
  type UnallocatedOutput
} from './core.js';

export interface AllocationRunSummary {
  runId: string;
  examCycleId: string;
  inputFingerprint: string;
  outputFingerprint: string;
  status: 'COMPLETED';
  stats: AllocationCoreResult['stats'];
  createdAt: string;
  isCurrent?: boolean;
}

export interface StoredAssignment extends SeatAssignmentOutput {
  assignmentId: string;
  seatId: string;
  runId: string;
  examCycleId: string;
  supersedesAssignmentId?: string;
}

export interface UnallocatedWorklistItem extends UnallocatedOutput {
  runId: string;
  examCycleId: string;
  applicationId: string;
  rollNo: string;
  resolved: boolean;
  resolvedNote: string | null;
  resolvedBy: string | null;
  createdAt: string;
}

export interface AllocationChangeRequestRecord {
  id: string;
  examCycleId: string;
  requestType: 'CANCEL_CENTRE' | 'REDUCE_CAPACITY' | 'RERUN';
  centreId: string | null;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'APPROVED' | 'EXECUTED';
  requestedBy: string;
  approvedBy: string | null;
  createdAt: string;
  approvedAt: string | null;
}

function hashAdvisoryKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash | 0;
}

function strField(obj: Record<string, unknown>, key: string, fallback = ''): string {
  const v = obj[key];
  return typeof v === 'string' ? v : fallback;
}

function csvCell(val: string | number | boolean | null | undefined): string {
  const str = val === null || val === undefined ? '' : String(val);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export class AllocationService {
  private readonly applicants = new Map<string, AllocationApplicantInput>();
  private readonly applicantEligibility = new Map<string, { feeSettled: boolean; waiverApproved: boolean }>();
  private readonly capacities = new Map<string, CentreShiftCapacityInput>();
  private readonly districtDistances = new Map<string, Map<string, string[]>>();
  private readonly runsByFingerprint = new Map<string, AllocationRunSummary>();
  private readonly runsById = new Map<string, AllocationRunSummary>();
  private readonly assignmentsByRun = new Map<string, StoredAssignment[]>();
  private currentAssignments: StoredAssignment[] = [];
  private currentUnallocated: UnallocatedWorklistItem[] = [];
  private currentRunId: string | null = null;
  private readonly cancelledCentres = new Set<string>();
  private readonly frozenCycles = new Map<string, { frozen: boolean; reason: string; frozenAt: string }>();
  private readonly changeRequests = new Map<string, AllocationChangeRequestRecord>();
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

  getCurrentAssignments(): readonly StoredAssignment[] {
    return this.currentAssignments;
  }

  upsertEligibleApplicant(input: AllocationApplicantInput): void {
    this.applicants.set(input.applicantId, input);
    this.applicantEligibility.set(input.applicantId, { feeSettled: true, waiverApproved: false });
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

  setDistrictDistanceOrder(examCycleId: string, sourceDistrict: string, orderedTargets: readonly string[]): void {
    let map = this.districtDistances.get(examCycleId);
    if (!map) {
      map = new Map();
      this.districtDistances.set(examCycleId, map);
    }
    map.set(sourceDistrict, [...orderedTargets]);
  }

  async upsertDistrictDistances(
    examCycleId: string,
    entries: readonly { sourceDistrict: string; targetDistrict: string; distanceRank: number }[]
  ): Promise<void> {
    const grouped = new Map<string, Array<{ target: string; rank: number }>>();
    for (const e of entries) {
      const list = grouped.get(e.sourceDistrict) ?? [];
      list.push({ target: e.targetDistrict, rank: e.distanceRank });
      grouped.set(e.sourceDistrict, list);
    }
    for (const [src, targets] of grouped.entries()) {
      targets.sort((a, b) => a.rank - b.rank || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
      this.setDistrictDistanceOrder(
        examCycleId,
        src,
        targets.map((t) => t.target)
      );
    }

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        for (const e of entries) {
          await client.query(
            `INSERT INTO district_distances (exam_cycle_id, source_district, target_district, distance_rank)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (exam_cycle_id, source_district, target_district)
             DO UPDATE SET distance_rank = EXCLUDED.distance_rank`,
            [examCycleId, e.sourceDistrict, e.targetDistrict, e.distanceRank]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  async registerCentreWithShiftsPg(params: {
    examCycleId: string;
    centreId: string;
    centreCode: string;
    districtCode: string;
    name: string;
    shifts: readonly {
      shiftId: ShiftId;
      totalSeats: number;
      groundSeats: number;
      scribeSlots: number;
    }[];
  }): Promise<void> {
    for (const sh of params.shifts) {
      this.upsertCentreCapacity({
        centreId: params.centreId,
        centreCode: params.centreCode,
        districtCode: params.districtCode,
        shiftId: sh.shiftId,
        totalSeats: sh.totalSeats,
        groundSeats: sh.groundSeats,
        scribeSlots: sh.scribeSlots,
        cancelled: false
      });
    }
    if (!this.options.pool) return;

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO centres (id, exam_cycle_id, centre_code, district_code, name, cancelled)
         VALUES ($1, $2, $3, $4, $5, FALSE)
         ON CONFLICT (id) DO UPDATE SET
           centre_code = EXCLUDED.centre_code,
           district_code = EXCLUDED.district_code,
           name = EXCLUDED.name`,
        [params.centreId, params.examCycleId, params.centreCode, params.districtCode, params.name]
      );

      for (const sh of params.shifts) {
        await client.query(
          `INSERT INTO centre_shift_capacity (
             id, exam_cycle_id, centre_id, shift_id, total_seats, ground_seats, scribe_slots
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (centre_id, shift_id) DO UPDATE SET
             total_seats = EXCLUDED.total_seats,
             ground_seats = EXCLUDED.ground_seats,
             scribe_slots = EXCLUDED.scribe_slots`,
          [
            newUuidV7(this.options.clock.nowMs()),
            params.examCycleId,
            params.centreId,
            sh.shiftId,
            sh.totalSeats,
            sh.groundSeats,
            sh.scribeSlots
          ]
        );
        await this.materialiseSeatsForCentreShift(
          client,
          params.examCycleId,
          params.centreId,
          sh.shiftId,
          sh.totalSeats,
          sh.groundSeats,
          sh.scribeSlots
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async materialiseSeatsForCentreShift(
    client: PoolClient,
    examCycleId: string,
    centreId: string,
    shiftId: ShiftId,
    totalSeats: number,
    groundSeats: number,
    scribeSlots: number
  ): Promise<void> {
    const existingRes = await client.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM seats WHERE centre_id = $1 AND shift_id = $2',
      [centreId, shiftId]
    );
    const existingCount = Number(existingRes.rows[0]?.count ?? '0');
    if (existingCount >= totalSeats) {
      return;
    }

    const scribeCap = Math.min(scribeSlots, totalSeats);
    const groundCap = Math.min(groundSeats, Math.max(0, totalSeats - scribeCap));
    const rows: Array<{ id: string; seatNo: string; seatClass: string }> = [];
    for (let ordinal = 1; ordinal <= totalSeats; ordinal++) {
      let seatClass = 'STANDARD';
      if (ordinal <= scribeCap) seatClass = 'SCRIBE_ADJACENT';
      else if (ordinal <= scribeCap + groundCap) seatClass = 'GROUND_FLOOR';
      rows.push({
        id: newUuidV7(this.options.clock.nowMs() + ordinal),
        seatNo: `${shiftId}-SLOT-${String(ordinal).padStart(4, '0')}`,
        seatClass
      });
    }

    const chunkSize = 500;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const batch = rows.slice(i, i + chunkSize);
      const values: unknown[] = [];
      const placeholders: string[] = [];
      let p = 1;
      for (const r of batch) {
        placeholders.push(`($${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)})`);
        values.push(r.id, examCycleId, centreId, shiftId, r.seatNo, r.seatClass);
      }
      await client.query(
        `INSERT INTO seats (id, exam_cycle_id, centre_id, shift_id, seat_no, seat_class)
         VALUES ${placeholders.join(',')}
         ON CONFLICT (centre_id, shift_id, seat_no) DO NOTHING`,
        values
      );
    }
  }

  async consumeReplicaEvent(rawEvent: unknown): Promise<{ handled: boolean; deduped: boolean }> {
    const parsed = EventEnvelopeSchema.safeParse(rawEvent);
    if (!parsed.success) return { handled: false, deduped: false };
    const env = parsed.data;
    const nowIso = this.options.clock.nowIso();

    const applyInMemory = () => {
      const p = env.payload;
      if (env.type === 'registration.application.submitted.v1') {
        const applicantId = strField(p, 'applicantId');
        const existing = this.applicants.get(applicantId);
        const prefs = (p['districtPreferences'] as [string, string, string] | undefined) ?? ['D01', 'D02', 'D03'];
        this.applicants.set(applicantId, {
          applicantId,
          applicationId: strField(p, 'applicationId'),
          rollNo: strField(p, 'rollNo'),
          submittedSeq: Number(p['submittedSeq'] ?? 1),
          districtPreferences: prefs,
          needsGroundFloor: Boolean(p['needsGroundFloor']),
          needsScribe: Boolean(p['needsScribe'])
        });
        if (!existing && !this.applicantEligibility.has(applicantId)) {
          this.applicantEligibility.set(applicantId, { feeSettled: false, waiverApproved: false });
        }
      } else if (env.type === 'registration.application.updated.v1') {
        const applicantId = strField(p, 'applicantId');
        const cur = this.applicants.get(applicantId);
        if (cur) {
          this.applicants.set(applicantId, {
            ...cur,
            districtPreferences: (p['districtPreferences'] as [string, string, string] | undefined) ?? cur.districtPreferences,
            needsGroundFloor: Boolean(p['needsGroundFloor']),
            needsScribe: Boolean(p['needsScribe'])
          });
        }
      } else if (env.type === 'registration.waiver.decided.v1') {
        const applicantId = strField(p, 'applicantId');
        const el = this.applicantEligibility.get(applicantId) ?? { feeSettled: false, waiverApproved: false };
        el.waiverApproved = Boolean(p['approved']);
        this.applicantEligibility.set(applicantId, el);
      } else if (env.type === 'registration.accessibility.decided.v1') {
        const applicantId = strField(p, 'applicantId');
        const cur = this.applicants.get(applicantId);
        if (cur && Boolean(p['approved'])) {
          this.applicants.set(applicantId, {
            ...cur,
            needsGroundFloor: Boolean(p['needsGroundFloor']),
            needsScribe: Boolean(p['needsScribe'])
          });
        }
      } else if (env.type === 'payment.fee.settled.v1') {
        const applicantId = strField(p, 'applicantId');
        const el = this.applicantEligibility.get(applicantId) ?? { feeSettled: false, waiverApproved: false };
        el.feeSettled = true;
        this.applicantEligibility.set(applicantId, el);
      }
    };

    if (!this.options.pool) {
      applyInMemory();
      return { handled: true, deduped: false };
    }

    const client = await this.options.pool.connect();
    let res: { processed: boolean; duplicate: boolean };
    try {
      await client.query('BEGIN');
      res = await consumeIdempotently(
        client,
        { eventId: env.id, consumer: 'allocation_svc', clock: this.options.clock },
        async () => {
          const p = env.payload;
          if (env.type === 'registration.application.submitted.v1') {
            await client.query(
              `INSERT INTO applicant_inputs_replica (
                applicant_id, exam_cycle_id, application_id, roll_no, submitted_seq,
                district_preferences, needs_ground_floor, needs_scribe, fee_settled, waiver_approved, updated_at
              ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,FALSE,FALSE,$9::timestamptz)
              ON CONFLICT (applicant_id, exam_cycle_id) DO UPDATE SET
                application_id = EXCLUDED.application_id,
                roll_no = EXCLUDED.roll_no,
                submitted_seq = EXCLUDED.submitted_seq,
                district_preferences = EXCLUDED.district_preferences,
                needs_ground_floor = EXCLUDED.needs_ground_floor,
                needs_scribe = EXCLUDED.needs_scribe,
                updated_at = EXCLUDED.updated_at`,
              [
                p['applicantId'],
                p['examCycleId'],
                p['applicationId'],
                p['rollNo'],
                Number(p['submittedSeq']),
                JSON.stringify(p['districtPreferences']),
                Boolean(p['needsGroundFloor']),
                Boolean(p['needsScribe']),
                nowIso
              ]
            );
          } else if (env.type === 'registration.application.updated.v1') {
            await client.query(
              `UPDATE applicant_inputs_replica
               SET district_preferences = $3::jsonb,
                   needs_ground_floor = $4,
                   needs_scribe = $5,
                   updated_at = $6::timestamptz
               WHERE applicant_id = $1 AND exam_cycle_id = $2`,
              [
                p['applicantId'],
                p['examCycleId'],
                JSON.stringify(p['districtPreferences']),
                Boolean(p['needsGroundFloor']),
                Boolean(p['needsScribe']),
                nowIso
              ]
            );
          } else if (env.type === 'registration.waiver.decided.v1') {
            const applicantId = strField(p, 'applicantId');
            const examCycleId = strField(p, 'examCycleId');
            const applicationId = strField(p, 'applicationId');
            if (applicantId && examCycleId) {
              await client.query(
                `INSERT INTO applicant_inputs_replica (
                  applicant_id, exam_cycle_id, application_id, roll_no, submitted_seq,
                  district_preferences, needs_ground_floor, needs_scribe, fee_settled, waiver_approved, updated_at
                ) VALUES ($1,$2,$3,'PENDING',0,'["D01","D02","D03"]'::jsonb,FALSE,FALSE,FALSE,$4,$5::timestamptz)
                ON CONFLICT (applicant_id, exam_cycle_id) DO UPDATE SET
                  waiver_approved = EXCLUDED.waiver_approved,
                  updated_at = EXCLUDED.updated_at`,
                [applicantId, examCycleId, applicationId || applicantId, Boolean(p['approved']), nowIso]
              );
            } else if (applicationId) {
              await client.query(
                `UPDATE applicant_inputs_replica SET waiver_approved = $2, updated_at = $3::timestamptz
                 WHERE application_id = $1`,
                [applicationId, Boolean(p['approved']), nowIso]
              );
            }
          } else if (env.type === 'registration.accessibility.decided.v1') {
            if (p['approved'] === true) {
              await client.query(
                `UPDATE applicant_inputs_replica
                 SET needs_ground_floor = $3,
                     needs_scribe = $4,
                     updated_at = $5::timestamptz
                 WHERE applicant_id = $1 AND exam_cycle_id = $2`,
                [p['applicantId'], p['examCycleId'], Boolean(p['needsGroundFloor']), Boolean(p['needsScribe']), nowIso]
              );
            }
          } else if (env.type === 'payment.fee.settled.v1') {
            const applicantId = strField(p, 'applicantId');
            const examCycleId = strField(p, 'examCycleId');
            const applicationId = strField(p, 'applicationId');
            if (applicantId && examCycleId) {
              await client.query(
                `INSERT INTO applicant_inputs_replica (
                  applicant_id, exam_cycle_id, application_id, roll_no, submitted_seq,
                  district_preferences, needs_ground_floor, needs_scribe, fee_settled, waiver_approved, updated_at
                ) VALUES ($1,$2,$3,'PENDING',0,'["D01","D02","D03"]'::jsonb,FALSE,FALSE,TRUE,FALSE,$4::timestamptz)
                ON CONFLICT (applicant_id, exam_cycle_id) DO UPDATE SET
                  fee_settled = TRUE,
                  updated_at = EXCLUDED.updated_at`,
                [applicantId, examCycleId, applicationId || applicantId, nowIso]
              );
            } else if (applicationId) {
              await client.query(
                `UPDATE applicant_inputs_replica SET fee_settled = TRUE, updated_at = $2::timestamptz
                 WHERE application_id = $1`,
                [applicationId, nowIso]
              );
            }
          } else if (env.type === 'control.exam-config.published.v1' || env.type === 'admitcard.run.started.v1') {
            const examCycleId = strField(p, 'examCycleId');
            const freezeAt = typeof p['allocationFreezeAt'] === 'string' ? p['allocationFreezeAt'] : null;
            if (examCycleId && (!freezeAt || this.options.clock.nowIso() >= freezeAt) && env.type === 'admitcard.run.started.v1') {
              await client.query(
                `INSERT INTO allocation_freeze (exam_cycle_id, frozen, frozen_at, reason, frozen_by)
                 VALUES ($1, TRUE, $2::timestamptz, 'admitcard_release', 'system')
                 ON CONFLICT (exam_cycle_id) DO UPDATE SET frozen = TRUE, frozen_at = EXCLUDED.frozen_at`,
                [examCycleId, nowIso]
              );
            }
          }
        }
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    if (res.processed) {
      applyInMemory();
    }
    return { handled: true, deduped: res.duplicate };
  }

  async freezeAllocation(examCycleId: string, reason: string, actorId = 'controller'): Promise<void> {
    const frozenAt = this.options.clock.nowIso();
    this.frozenCycles.set(examCycleId, { frozen: true, reason, frozenAt });
    if (!this.options.pool) return;
    await this.options.pool.query(
      `INSERT INTO allocation_freeze (exam_cycle_id, frozen, frozen_at, reason, frozen_by)
       VALUES ($1, TRUE, $2::timestamptz, $3, $4)
       ON CONFLICT (exam_cycle_id) DO UPDATE SET
         frozen = TRUE,
         frozen_at = EXCLUDED.frozen_at,
         reason = EXCLUDED.reason,
         frozen_by = EXCLUDED.frozen_by`,
      [examCycleId, frozenAt, reason, actorId]
    );
  }

  async submitChangeRequest(params: {
    examCycleId: string;
    requestType: 'CANCEL_CENTRE' | 'REDUCE_CAPACITY' | 'RERUN';
    centreId?: string;
    payload: Record<string, unknown>;
    requestedBy: string;
  }): Promise<AllocationChangeRequestRecord> {
    const record: AllocationChangeRequestRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      examCycleId: params.examCycleId,
      requestType: params.requestType,
      centreId: params.centreId ?? null,
      payload: params.payload,
      status: 'PENDING',
      requestedBy: params.requestedBy,
      approvedBy: null,
      createdAt: this.options.clock.nowIso(),
      approvedAt: null
    };
    this.changeRequests.set(record.id, record);
    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO allocation_change_requests (
          id, exam_cycle_id, request_type, centre_id, payload, status, requested_by, created_at
        ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::timestamptz)`,
        [
          record.id,
          record.examCycleId,
          record.requestType,
          record.centreId,
          JSON.stringify(record.payload),
          record.status,
          record.requestedBy,
          record.createdAt
        ]
      );
    }
    return record;
  }

  async approveChangeRequest(requestId: string, approvedBy: string): Promise<AllocationChangeRequestRecord> {
    const approvedAt = this.options.clock.nowIso();
    if (this.options.pool) {
      const res = await this.options.pool.query<{
        id: string;
        exam_cycle_id: string;
        request_type: 'CANCEL_CENTRE' | 'REDUCE_CAPACITY' | 'RERUN';
        centre_id: string | null;
        payload: Record<string, unknown>;
        status: 'PENDING' | 'APPROVED' | 'EXECUTED';
        requested_by: string;
        approved_by: string | null;
        created_at: Date;
        approved_at: Date | null;
      }>(
        `UPDATE allocation_change_requests
         SET status = 'APPROVED', approved_by = $2, approved_at = $3::timestamptz
         WHERE id = $1
         RETURNING *`,
        [requestId, approvedBy, approvedAt]
      );
      const row = res.rows[0];
      if (!row) throw new HttpProblemError({ status: 404, title: 'Change Request Not Found' });
      const rec: AllocationChangeRequestRecord = {
        id: row.id,
        examCycleId: row.exam_cycle_id,
        requestType: row.request_type,
        centreId: row.centre_id,
        payload: row.payload,
        status: row.status,
        requestedBy: row.requested_by,
        approvedBy: row.approved_by,
        createdAt: row.created_at.toISOString(),
        approvedAt: row.approved_at ? row.approved_at.toISOString() : null
      };
      this.changeRequests.set(rec.id, rec);
      return rec;
    }

    const req = this.changeRequests.get(requestId);
    if (!req) throw new HttpProblemError({ status: 404, title: 'Change Request Not Found' });
    req.status = 'APPROVED';
    req.approvedBy = approvedBy;
    req.approvedAt = approvedAt;
    return req;
  }

  private async ensureNotFrozenOrApproved(
    examCycleId: string,
    changeRequestId?: string,
    client?: PoolClient
  ): Promise<void> {
    let isFrozen = this.frozenCycles.get(examCycleId)?.frozen ?? false;
    if (client) {
      const fRes = await client.query<{ frozen: boolean }>(
        'SELECT frozen FROM allocation_freeze WHERE exam_cycle_id = $1',
        [examCycleId]
      );
      isFrozen = fRes.rows[0]?.frozen ?? false;
    }
    if (!isFrozen) return;

    if (!changeRequestId) {
      throw new HttpProblemError({
        status: 423,
        title: 'Allocation Frozen After Admit Card Release',
        detail: 'Submit and approve a controlled change request to mutate allocation'
      });
    }

    if (client) {
      const crRes = await client.query<{ status: string }>(
        'SELECT status FROM allocation_change_requests WHERE id = $1 AND exam_cycle_id = $2',
        [changeRequestId, examCycleId]
      );
      if (crRes.rows[0]?.status !== 'APPROVED') {
        throw new HttpProblemError({ status: 423, title: 'Approved Change Request Required' });
      }
      await client.query(
        `UPDATE allocation_change_requests SET status = 'EXECUTED' WHERE id = $1`,
        [changeRequestId]
      );
    } else {
      const cr = this.changeRequests.get(changeRequestId);
      if (!cr || cr.examCycleId !== examCycleId || cr.status !== 'APPROVED') {
        throw new HttpProblemError({ status: 423, title: 'Approved Change Request Required' });
      }
      cr.status = 'EXECUTED';
    }
  }

  private async loadPgInputs(
    client: PoolClient,
    examCycleId: string
  ): Promise<{
    applicants: AllocationApplicantInput[];
    capacities: CentreShiftCapacityInput[];
    distances: Map<string, string[]>;
  }> {
    const appRes = await client.query<{
      applicant_id: string;
      application_id: string;
      roll_no: string;
      submitted_seq: string;
      district_preferences: [string, string, string];
      needs_ground_floor: boolean;
      needs_scribe: boolean;
    }>(
      `SELECT applicant_id, application_id, roll_no, submitted_seq::text,
              district_preferences, needs_ground_floor, needs_scribe
       FROM applicant_inputs_replica
       WHERE exam_cycle_id = $1
         AND (fee_settled = TRUE OR waiver_approved = TRUE)
         AND roll_no <> 'PENDING'
       ORDER BY submitted_seq ASC, applicant_id ASC`,
      [examCycleId]
    );

    const capRes = await client.query<{
      centre_id: string;
      centre_code: string;
      district_code: string;
      shift_id: ShiftId;
      total_seats: number;
      ground_seats: number;
      scribe_slots: number;
      cancelled: boolean;
    }>(
      `SELECT c.id AS centre_id, c.centre_code, c.district_code, c.cancelled,
              csc.shift_id, csc.total_seats, csc.ground_seats, csc.scribe_slots
       FROM centre_shift_capacity csc
       JOIN centres c ON c.id = csc.centre_id
       WHERE csc.exam_cycle_id = $1
       ORDER BY c.district_code ASC, c.centre_code ASC, csc.shift_id ASC`,
      [examCycleId]
    );

    const distRes = await client.query<{
      source_district: string;
      target_district: string;
    }>(
      `SELECT source_district, target_district
       FROM district_distances
       WHERE exam_cycle_id = $1
       ORDER BY source_district ASC, distance_rank ASC, target_district ASC`,
      [examCycleId]
    );
    const distances = new Map<string, string[]>();
    for (const r of distRes.rows) {
      const list = distances.get(r.source_district) ?? [];
      list.push(r.target_district);
      distances.set(r.source_district, list);
    }

    return {
      applicants: appRes.rows.map((r) => ({
        applicantId: r.applicant_id,
        applicationId: r.application_id,
        rollNo: r.roll_no,
        submittedSeq: Number(r.submitted_seq),
        districtPreferences: r.district_preferences,
        needsGroundFloor: r.needs_ground_floor,
        needsScribe: r.needs_scribe
      })),
      capacities: capRes.rows.map((r) => ({
        centreId: r.centre_id,
        centreCode: r.centre_code,
        districtCode: r.district_code,
        shiftId: r.shift_id,
        totalSeats: r.total_seats,
        groundSeats: r.ground_seats,
        scribeSlots: r.scribe_slots,
        cancelled: r.cancelled
      })),
      distances
    };
  }

  async triggerRun(
    params: { examCycleId: string; dryRun?: boolean; changeRequestId?: string },
    correlationId: string
  ): Promise<AllocationRunSummary> {
    if (!this.options.pool) {
      return this.triggerRunMemory(params, correlationId);
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [
        hashAdvisoryKey(`alloc:${params.examCycleId}`)
      ]);

      if (!params.dryRun) {
        await this.ensureNotFrozenOrApproved(params.examCycleId, params.changeRequestId, client);
      }

      const { applicants, capacities, distances } = await this.loadPgInputs(client, params.examCycleId);
      const result = allocateSeats(applicants, capacities, distances);

      if (!params.dryRun) {
        const existingRes = await client.query<{
          id: string;
          exam_cycle_id: string;
          input_fingerprint: string;
          output_fingerprint: string;
          assigned_count: number;
          overflow_count: number;
          unallocated_count: number;
          created_at: Date;
        }>(
          `SELECT id, exam_cycle_id, input_fingerprint, output_fingerprint,
                  assigned_count, overflow_count, unallocated_count, created_at
           FROM allocation_runs
           WHERE exam_cycle_id = $1 AND input_fingerprint = $2`,
          [params.examCycleId, result.inputFingerprint]
        );
        const existing = existingRes.rows[0];
        if (existing) {
          await client.query('COMMIT');
          return {
            runId: existing.id,
            examCycleId: existing.exam_cycle_id,
            inputFingerprint: existing.input_fingerprint,
            outputFingerprint: existing.output_fingerprint,
            status: 'COMPLETED',
            stats: result.stats,
            createdAt: existing.created_at.toISOString()
          };
        }
      }

      const runId = newUuidV7(this.options.clock.nowMs());
      const createdAt = this.options.clock.nowIso();

      if (params.dryRun) {
        await client.query('ROLLBACK');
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

      this.assertCoreResultValid(result, capacities);

      await client.query(
        `UPDATE allocation_runs SET is_current = FALSE WHERE exam_cycle_id = $1 AND is_current = TRUE`,
        [params.examCycleId]
      );

      await client.query(
        `INSERT INTO allocation_runs (
          id, exam_cycle_id, input_fingerprint, output_fingerprint, status,
          assigned_count, overflow_count, unallocated_count, is_current, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,FALSE,$9::timestamptz)`,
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

      // Map assignments onto real materialised seats in PG
      const seatRows = await client.query<{
        id: string;
        centre_id: string;
        shift_id: ShiftId;
        seat_no: string;
        seat_class: string;
      }>(
        `SELECT id, centre_id, shift_id, seat_no, seat_class
         FROM seats
         WHERE exam_cycle_id = $1
         ORDER BY centre_id ASC, shift_id ASC, seat_no ASC`,
        [params.examCycleId]
      );

      const freeByClass = new Map<string, Array<{ id: string; seatNo: string }>>();
      const freeByCentreShift = new Map<string, Array<{ id: string; seatNo: string }>>();
      for (const sr of seatRows.rows) {
        const clsKey = `${sr.centre_id}:${sr.shift_id}:${sr.seat_class}`;
        const listCls = freeByClass.get(clsKey) ?? [];
        listCls.push({ id: sr.id, seatNo: sr.seat_no });
        freeByClass.set(clsKey, listCls);

        const csKey = `${sr.centre_id}:${sr.shift_id}`;
        const listCs = freeByCentreShift.get(csKey) ?? [];
        listCs.push({ id: sr.id, seatNo: sr.seat_no });
        freeByCentreShift.set(csKey, listCs);
      }

      const assignedSeatIds = new Set<string>();
      const storedRows: StoredAssignment[] = result.assignments.map((a) => {
        const clsPool = freeByClass.get(`${a.centreId}:${a.shiftId}:${a.seatClass}`) ?? [];
        let picked = clsPool.shift();
        while (picked && assignedSeatIds.has(picked.id)) {
          picked = clsPool.shift();
        }
        if (!picked) {
          const csPool = freeByCentreShift.get(`${a.centreId}:${a.shiftId}`) ?? [];
          picked = csPool.shift();
          while (picked && assignedSeatIds.has(picked.id)) {
            picked = csPool.shift();
          }
        }
        const seatId = picked?.id ?? newUuidV7(this.options.clock.nowMs());
        assignedSeatIds.add(seatId);
        return {
          ...a,
          assignmentId: newUuidV7(this.options.clock.nowMs()),
          seatId,
          runId,
          examCycleId: params.examCycleId
        };
      });

      // Stage rows in assignments_staging in chunks (ALC-06)
      await this.bulkInsertStaging(client, storedRows);

      // SQL invariant validation before promotion (ALC-06)
      const valRes = await client.query<{
        total_rows: string;
        distinct_applicants: string;
        distinct_seats: string;
        over_cap_count: string;
      }>(
        `SELECT
           (SELECT COUNT(*) FROM assignments_staging WHERE run_id = $1)::text AS total_rows,
           (SELECT COUNT(DISTINCT applicant_id) FROM assignments_staging WHERE run_id = $1)::text AS distinct_applicants,
           (SELECT COUNT(DISTINCT seat_id) FROM assignments_staging WHERE run_id = $1)::text AS distinct_seats,
           (SELECT COUNT(*) FROM (
             SELECT s.centre_id, s.shift_id
             FROM assignments_staging s
             JOIN centre_shift_capacity c ON c.centre_id = s.centre_id AND c.shift_id = s.shift_id
             WHERE s.run_id = $1
             GROUP BY s.centre_id, s.shift_id, c.total_seats
             HAVING COUNT(*) > c.total_seats
           ) t)::text AS over_cap_count`,
        [runId]
      );
      const val = valRes.rows[0];
      if (
        !val ||
        val.total_rows !== val.distinct_applicants ||
        val.total_rows !== val.distinct_seats ||
        val.over_cap_count !== '0'
      ) {
        throw new Error(`Pre-promotion SQL invariant check failed for run ${runId}`);
      }

      // Atomic promotion (ALC-06)
      await client.query(`DELETE FROM assignments WHERE exam_cycle_id = $1`, [params.examCycleId]);
      await this.bulkInsertAssignments(client, storedRows, createdAt);
      await client.query(`UPDATE allocation_runs SET is_current = TRUE WHERE id = $1`, [runId]);

      if (result.unallocated.length > 0) {
        const appById = new Map(applicants.map((a) => [a.applicantId, a]));
        for (const u of result.unallocated) {
          const app = appById.get(u.applicantId);
          await client.query(
            `INSERT INTO unallocated_candidates (
              run_id, exam_cycle_id, applicant_id, application_id, roll_no, reason, created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
            ON CONFLICT (run_id, applicant_id) DO NOTHING`,
            [
              runId,
              params.examCycleId,
              u.applicantId,
              app?.applicationId ?? u.applicantId,
              app?.rollNo ?? 'UNKNOWN',
              u.reason,
              createdAt
            ]
          );
        }
      }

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
      await enqueueOutboxEvent(client, runCompletedEvt);

      const seatEvents = storedRows.map((a) =>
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
            seatId: a.seatId,
            seatNo: a.seatNo,
            seatClass: a.seatClass,
            overflow: a.overflow
          }
        })
      );
      await this.bulkInsertOutbox(client, seatEvents);

      await client.query('COMMIT');

      const summary: AllocationRunSummary = {
        runId,
        examCycleId: params.examCycleId,
        inputFingerprint: result.inputFingerprint,
        outputFingerprint: result.outputFingerprint,
        status: 'COMPLETED',
        stats: result.stats,
        createdAt,
        isCurrent: true
      };
      this.currentRunId = runId;
      this.currentAssignments = storedRows;
      this.runsByFingerprint.set(`${params.examCycleId}:${result.inputFingerprint}`, summary);
      this.runsById.set(runId, summary);
      this.assignmentsByRun.set(runId, storedRows);
      return summary;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private triggerRunMemory(
    params: { examCycleId: string; dryRun?: boolean; changeRequestId?: string },
    correlationId: string
  ): AllocationRunSummary {
    const appList: AllocationApplicantInput[] = [];
    for (const a of this.applicants.values()) {
      const el = this.applicantEligibility.get(a.applicantId);
      if (!el || el.feeSettled || el.waiverApproved) {
        appList.push(a);
      }
    }
    const capList = Array.from(this.capacities.values());
    const distOrder = this.districtDistances.get(params.examCycleId);
    const result = allocateSeats(appList, capList, distOrder);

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

    this.assertCoreResultValid(result, capList);

    const summary: AllocationRunSummary = {
      runId,
      examCycleId: params.examCycleId,
      inputFingerprint: result.inputFingerprint,
      outputFingerprint: result.outputFingerprint,
      status: 'COMPLETED',
      stats: result.stats,
      createdAt,
      isCurrent: true
    };

    const storedRows: StoredAssignment[] = result.assignments.map((a) => ({
      ...a,
      assignmentId: newUuidV7(this.options.clock.nowMs()),
      seatId: newUuidV7(this.options.clock.nowMs()),
      runId,
      examCycleId: params.examCycleId
    }));

    const appById = new Map(appList.map((a) => [a.applicantId, a]));
    this.currentUnallocated = result.unallocated.map((u) => {
      const app = appById.get(u.applicantId);
      return {
        ...u,
        runId,
        examCycleId: params.examCycleId,
        applicationId: app?.applicationId ?? u.applicantId,
        rollNo: app?.rollNo ?? 'UNKNOWN',
        resolved: false,
        resolvedNote: null,
        resolvedBy: null,
        createdAt
      };
    });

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

    for (const prev of this.runsById.values()) {
      prev.isCurrent = false;
    }
    this.runsByFingerprint.set(`${params.examCycleId}:${result.inputFingerprint}`, summary);
    this.runsById.set(runId, summary);
    this.assignmentsByRun.set(runId, storedRows);
    this.currentRunId = runId;
    this.currentAssignments = storedRows;
    this.emittedEvents.push(runCompletedEvt);

    for (const a of storedRows) {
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
            seatId: a.seatId,
            seatNo: a.seatNo,
            seatClass: a.seatClass,
            overflow: a.overflow
          }
        })
      );
    }

    return summary;
  }

  private async bulkInsertStaging(client: PoolClient, rows: readonly StoredAssignment[]): Promise<void> {
    const chunkSize = 500;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const batch = rows.slice(i, i + chunkSize);
      const values: unknown[] = [];
      const placeholders: string[] = [];
      let p = 1;
      for (const a of batch) {
        placeholders.push(
          `($${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)})`
        );
        values.push(
          a.runId,
          a.examCycleId,
          a.applicantId,
          a.applicationId,
          a.rollNo,
          a.centreId,
          a.shiftId,
          a.seatId,
          a.seatNo,
          a.seatClass,
          a.overflow,
          a.preferenceMatched
        );
      }
      await client.query(
        `INSERT INTO assignments_staging (
          run_id, exam_cycle_id, applicant_id, application_id, roll_no,
          centre_id, shift_id, seat_id, seat_no, seat_class, overflow, preference_matched
        ) VALUES ${placeholders.join(',')}`,
        values
      );
    }
  }

  private async bulkInsertAssignments(
    client: PoolClient,
    rows: readonly StoredAssignment[],
    assignedAt: string
  ): Promise<void> {
    const chunkSize = 500;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const batch = rows.slice(i, i + chunkSize);
      const values: unknown[] = [];
      const placeholders: string[] = [];
      let p = 1;
      for (const a of batch) {
        placeholders.push(
          `($${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)}::timestamptz,$${String(p++)})`
        );
        values.push(
          a.assignmentId,
          a.runId,
          a.examCycleId,
          a.applicantId,
          a.applicationId,
          a.rollNo,
          a.centreId,
          a.shiftId,
          a.seatId,
          a.seatNo,
          a.seatClass,
          a.overflow,
          assignedAt,
          a.preferenceMatched
        );
      }
      await client.query(
        `INSERT INTO assignments (
          id, run_id, exam_cycle_id, applicant_id, application_id, roll_no,
          centre_id, shift_id, seat_id, seat_no, seat_class, overflow, assigned_at, preference_matched
        ) VALUES ${placeholders.join(',')}`,
        values
      );
    }
  }

  private async bulkInsertOutbox(client: PoolClient, events: readonly EventEnvelope[]): Promise<void> {
    const chunkSize = 400;
    for (let i = 0; i < events.length; i += chunkSize) {
      const batch = events.slice(i, i + chunkSize);
      const values: unknown[] = [];
      const placeholders: string[] = [];
      let p = 1;
      for (const evt of batch) {
        placeholders.push(
          `($${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)}::timestamptz,$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)},$${String(p++)}::jsonb)`
        );
        values.push(
          evt.id,
          evt.type,
          evt.version,
          evt.occurredAt,
          evt.producer,
          evt.aggregateId,
          evt.aggregateVersion,
          evt.correlationId,
          evt.causationId,
          evt.traceparent,
          JSON.stringify(evt.payload)
        );
      }
      await client.query(
        `INSERT INTO outbox_events (
          id, type, version, occurred_at, producer, aggregate_id, aggregate_version,
          correlation_id, causation_id, traceparent, payload
        ) VALUES ${placeholders.join(',')}
        ON CONFLICT (id) DO NOTHING`,
        values
      );
    }
  }

  async cancelCentre(
    params: { examCycleId: string; centreId: string; reason: string; changeRequestId?: string },
    correlationId: string
  ): Promise<{ movedCount: number; unallocatedCount: number; keptCount: number; idempotent: boolean }> {
    if (!this.options.pool) {
      return this.cancelCentreMemory(params, correlationId);
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [
        hashAdvisoryKey(`alloc:${params.examCycleId}`)
      ]);

      const priorCancel = await client.query<{
        moved_count: number;
        unallocated_count: number;
        kept_count: number;
      }>(
        `SELECT moved_count, unallocated_count, kept_count
         FROM centre_cancellations WHERE exam_cycle_id = $1 AND centre_id = $2`,
        [params.examCycleId, params.centreId]
      );
      const already = priorCancel.rows[0];
      if (already) {
        await client.query('COMMIT');
        return {
          movedCount: already.moved_count,
          unallocatedCount: already.unallocated_count,
          keptCount: already.kept_count,
          idempotent: true
        };
      }

      await this.ensureNotFrozenOrApproved(params.examCycleId, params.changeRequestId, client);

      const runRes = await client.query<{ id: string }>(
        `SELECT id FROM allocation_runs WHERE exam_cycle_id = $1 AND is_current = TRUE LIMIT 1`,
        [params.examCycleId]
      );
      const currentRunId = runRes.rows[0]?.id;
      if (!currentRunId) {
        throw new HttpProblemError({ status: 409, title: 'No Active Allocation Run' });
      }

      await client.query(
        `UPDATE centres SET cancelled = TRUE WHERE id = $1 AND exam_cycle_id = $2`,
        [params.centreId, params.examCycleId]
      );

      const curAssRes = await client.query<{
        id: string;
        applicant_id: string;
        application_id: string;
        roll_no: string;
        centre_id: string;
        centre_code: string;
        district_code: string;
        shift_id: ShiftId;
        seat_id: string;
        seat_no: string;
        seat_class: 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE_ADJACENT';
        overflow: boolean;
        preference_matched: number;
      }>(
        `SELECT a.id, a.applicant_id, a.application_id, a.roll_no, a.centre_id,
                c.centre_code, c.district_code, a.shift_id, a.seat_id, a.seat_no,
                a.seat_class, a.overflow, a.preference_matched
         FROM assignments a
         JOIN centres c ON c.id = a.centre_id
         WHERE a.exam_cycle_id = $1`,
        [params.examCycleId]
      );

      const prevAssignments: StoredAssignment[] = curAssRes.rows.map((r) => ({
        assignmentId: r.id,
        runId: currentRunId,
        examCycleId: params.examCycleId,
        applicantId: r.applicant_id,
        applicationId: r.application_id,
        rollNo: r.roll_no,
        centreId: r.centre_id,
        centreCode: r.centre_code,
        districtCode: r.district_code,
        shiftId: r.shift_id,
        seatId: r.seat_id,
        seatNo: r.seat_no,
        seatClass: r.seat_class,
        overflow: r.overflow,
        preferenceMatched: (r.preference_matched as 0 | 1 | 2 | 3)
      }));

      const { applicants, capacities, distances } = await this.loadPgInputs(client, params.examCycleId);
      const appMap = new Map(applicants.map((a) => [a.applicantId, a]));

      const reloc = relocateCancelledCentre(
        prevAssignments,
        appMap,
        capacities,
        params.centreId,
        distances
      );

      const prevByApplicant = new Map(prevAssignments.map((a) => [a.applicantId, a]));
      const usedSeatIds = new Set(
        reloc.keptAssignments.map((k) => (k as StoredAssignment).seatId)
      );

      const seatRows = await client.query<{
        id: string;
        centre_id: string;
        shift_id: ShiftId;
        seat_class: string;
      }>(
        `SELECT id, centre_id, shift_id, seat_class FROM seats
         WHERE exam_cycle_id = $1
         ORDER BY centre_id, shift_id, seat_no`,
        [params.examCycleId]
      );
      const freeByCls = new Map<string, string[]>();
      const freeByCs = new Map<string, string[]>();
      for (const s of seatRows.rows) {
        if (usedSeatIds.has(s.id)) continue;
        const ck = `${s.centre_id}:${s.shift_id}:${s.seat_class}`;
        const lc = freeByCls.get(ck) ?? [];
        lc.push(s.id);
        freeByCls.set(ck, lc);

        const csk = `${s.centre_id}:${s.shift_id}`;
        const lcs = freeByCs.get(csk) ?? [];
        lcs.push(s.id);
        freeByCs.set(csk, lcs);
      }

      const nowIso = this.options.clock.nowIso();
      if (reloc.releasedApplicantIds.length > 0) {
        await client.query(
          `DELETE FROM assignments WHERE exam_cycle_id = $1 AND applicant_id = ANY($2::uuid[])`,
          [params.examCycleId, reloc.releasedApplicantIds]
        );
      }

      const movedStored: StoredAssignment[] = reloc.movedAssignments.map((m) => {
        const clsPool = freeByCls.get(`${m.centreId}:${m.shiftId}:${m.seatClass}`) ?? [];
        let seatId = clsPool.shift();
        while (seatId && usedSeatIds.has(seatId)) seatId = clsPool.shift();
        if (!seatId) {
          const csPool = freeByCs.get(`${m.centreId}:${m.shiftId}`) ?? [];
          seatId = csPool.shift();
          while (seatId && usedSeatIds.has(seatId)) seatId = csPool.shift();
        }
        const finalSeatId = seatId ?? newUuidV7(this.options.clock.nowMs());
        usedSeatIds.add(finalSeatId);
        const prev = prevByApplicant.get(m.applicantId);
        return {
          ...m,
          assignmentId: newUuidV7(this.options.clock.nowMs()),
          seatId: finalSeatId,
          runId: currentRunId,
          examCycleId: params.examCycleId,
          supersedesAssignmentId: prev?.assignmentId
        };
      });

      if (movedStored.length > 0) {
        await this.bulkInsertAssignments(client, movedStored, nowIso);
      }

      for (const u of reloc.unallocated) {
        const app = appMap.get(u.applicantId);
        await client.query(
          `INSERT INTO unallocated_candidates (
            run_id, exam_cycle_id, applicant_id, application_id, roll_no, reason, created_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
          ON CONFLICT (run_id, applicant_id) DO NOTHING`,
          [
            currentRunId,
            params.examCycleId,
            u.applicantId,
            app?.applicationId ?? u.applicantId,
            app?.rollNo ?? 'UNKNOWN',
            u.reason,
            nowIso
          ]
        );
      }

      const eventsToEmit: EventEnvelope[] = [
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
            runId: currentRunId,
            affectedApplicantIds: reloc.releasedApplicantIds,
            reason: params.reason,
            cancelledAt: nowIso
          }
        })
      ];

      for (const appId of reloc.releasedApplicantIds) {
        const prev = prevByApplicant.get(appId);
        if (prev) {
          eventsToEmit.push(
            buildEventEnvelope({
              type: 'allocation.seat.released.v1',
              producer: 'parikshahub_allocation_svc',
              aggregateId: appId,
              aggregateVersion: 1,
              correlationId,
              clock: this.options.clock,
              payload: {
                runId: currentRunId,
                examCycleId: params.examCycleId,
                applicantId: appId,
                seatId: prev.seatId,
                centreId: prev.centreId,
                shiftId: prev.shiftId,
                reason: params.reason
              }
            })
          );
        }
      }

      for (const m of movedStored) {
        eventsToEmit.push(
          buildEventEnvelope({
            type: 'allocation.seat.assigned.v1',
            producer: 'parikshahub_allocation_svc',
            aggregateId: m.applicantId,
            aggregateVersion: 2,
            correlationId,
            clock: this.options.clock,
            payload: {
              runId: currentRunId,
              examCycleId: params.examCycleId,
              applicantId: m.applicantId,
              applicationId: m.applicationId,
              rollNo: m.rollNo,
              centreId: m.centreId,
              centreCode: m.centreCode,
              districtCode: m.districtCode,
              shiftId: m.shiftId,
              seatId: m.seatId,
              seatNo: m.seatNo,
              seatClass: m.seatClass,
              overflow: m.overflow,
              supersedesAssignmentId: m.supersedesAssignmentId
            }
          })
        );
      }

      await this.bulkInsertOutbox(client, eventsToEmit);
      await client.query(
        `INSERT INTO centre_cancellations (
          exam_cycle_id, centre_id, run_id, reason, moved_count, unallocated_count, kept_count, cancelled_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,
        [
          params.examCycleId,
          params.centreId,
          currentRunId,
          params.reason,
          movedStored.length,
          reloc.unallocated.length,
          reloc.keptAssignments.length,
          nowIso
        ]
      );

      await client.query('COMMIT');
      return {
        movedCount: movedStored.length,
        unallocatedCount: reloc.unallocated.length,
        keptCount: reloc.keptAssignments.length,
        idempotent: false
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private cancelCentreMemory(
    params: { examCycleId: string; centreId: string; reason: string; changeRequestId?: string },
    correlationId: string
  ) {
    if (!this.currentRunId) {
      throw new HttpProblemError({ status: 409, title: 'No Active Allocation Run' });
    }
    const cancelKey = `${params.examCycleId}:${params.centreId}`;
    if (this.cancelledCentres.has(cancelKey)) {
      return {
        movedCount: 0,
        unallocatedCount: this.currentUnallocated.length,
        keptCount: this.currentAssignments.length,
        idempotent: true
      };
    }

    const frozen = this.frozenCycles.get(params.examCycleId)?.frozen ?? false;
    if (frozen) {
      const cr = params.changeRequestId ? this.changeRequests.get(params.changeRequestId) : undefined;
      if (!cr || cr.examCycleId !== params.examCycleId || cr.status !== 'APPROVED') {
        throw new HttpProblemError({ status: 423, title: 'Allocation Frozen After Admit Card Release' });
      }
      cr.status = 'EXECUTED';
    }

    this.cancelledCentres.add(cancelKey);
    for (const cap of this.capacities.values()) {
      if (cap.centreId === params.centreId) {
        cap.cancelled = true;
      }
    }

    const prevByApplicant = new Map(this.currentAssignments.map((a) => [a.applicantId, a]));
    const reloc = relocateCancelledCentre(
      this.currentAssignments,
      this.applicants,
      Array.from(this.capacities.values()),
      params.centreId,
      this.districtDistances.get(params.examCycleId)
    );

    const runId = this.currentRunId;
    const movedStored: StoredAssignment[] = reloc.movedAssignments.map((m) => ({
      ...m,
      assignmentId: newUuidV7(this.options.clock.nowMs()),
      seatId: newUuidV7(this.options.clock.nowMs()),
      runId,
      examCycleId: params.examCycleId,
      supersedesAssignmentId: prevByApplicant.get(m.applicantId)?.assignmentId
    }));

    this.currentAssignments = [
      ...(reloc.keptAssignments as StoredAssignment[]),
      ...movedStored
    ];
    if (runId) {
      this.assignmentsByRun.set(runId, this.currentAssignments);
    }

    const nowIso = this.options.clock.nowIso();
    for (const u of reloc.unallocated) {
      const app = this.applicants.get(u.applicantId);
      this.currentUnallocated.push({
        ...u,
        runId,
        examCycleId: params.examCycleId,
        applicationId: app?.applicationId ?? u.applicantId,
        rollNo: app?.rollNo ?? 'UNKNOWN',
        resolved: false,
        resolvedNote: null,
        resolvedBy: null,
        createdAt: nowIso
      });
    }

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
          runId,
          affectedApplicantIds: reloc.releasedApplicantIds,
          reason: params.reason,
          cancelledAt: nowIso
        }
      })
    );

    for (const appId of reloc.releasedApplicantIds) {
      const prev = prevByApplicant.get(appId);
      if (prev) {
        this.emittedEvents.push(
          buildEventEnvelope({
            type: 'allocation.seat.released.v1',
            producer: 'parikshahub_allocation_svc',
            aggregateId: appId,
            aggregateVersion: 1,
            correlationId,
            clock: this.options.clock,
            payload: {
              runId,
              examCycleId: params.examCycleId,
              applicantId: appId,
              seatId: prev.seatId,
              centreId: prev.centreId,
              shiftId: prev.shiftId,
              reason: params.reason
            }
          })
        );
      }
    }

    for (const m of movedStored) {
      this.emittedEvents.push(
        buildEventEnvelope({
          type: 'allocation.seat.assigned.v1',
          producer: 'parikshahub_allocation_svc',
          aggregateId: m.applicantId,
          aggregateVersion: 2,
          correlationId,
          clock: this.options.clock,
          payload: {
            runId,
            examCycleId: params.examCycleId,
            applicantId: m.applicantId,
            applicationId: m.applicationId,
            rollNo: m.rollNo,
            centreId: m.centreId,
            centreCode: m.centreCode,
            districtCode: m.districtCode,
            shiftId: m.shiftId,
            seatId: m.seatId,
            seatNo: m.seatNo,
            seatClass: m.seatClass,
            overflow: m.overflow,
            supersedesAssignmentId: m.supersedesAssignmentId
          }
        })
      );
    }

    return {
      movedCount: movedStored.length,
      unallocatedCount: reloc.unallocated.length,
      keptCount: reloc.keptAssignments.length,
      idempotent: false
    };
  }

  async reduceCapacity(
    params: {
      examCycleId: string;
      centreId: string;
      shiftId: ShiftId;
      newTotalSeats: number;
      reason: string;
      changeRequestId?: string;
    },
    correlationId: string
  ) {
    if (!this.options.pool) {
      const frozen = this.frozenCycles.get(params.examCycleId)?.frozen ?? false;
      if (frozen) {
        const cr = params.changeRequestId ? this.changeRequests.get(params.changeRequestId) : undefined;
        if (!cr || cr.examCycleId !== params.examCycleId || cr.status !== 'APPROVED') {
          throw new HttpProblemError({ status: 423, title: 'Allocation Frozen After Admit Card Release' });
        }
        cr.status = 'EXECUTED';
      }

      const key = `${params.centreId}:${params.shiftId}`;
      const cap = this.capacities.get(key);
      if (!cap) throw new HttpProblemError({ status: 404, title: 'Centre Shift Not Found' });
      cap.totalSeats = params.newTotalSeats;
      cap.groundSeats = Math.min(cap.groundSeats, params.newTotalSeats);
      cap.scribeSlots = Math.min(cap.scribeSlots, params.newTotalSeats);

      const reloc = reduceCentreShiftCapacity(
        this.currentAssignments,
        this.applicants,
        Array.from(this.capacities.values()),
        params.centreId,
        params.shiftId,
        params.newTotalSeats,
        this.districtDistances.get(params.examCycleId)
      );
      const prevByApp = new Map(this.currentAssignments.map((a) => [a.applicantId, a]));
      const movedStored: StoredAssignment[] = reloc.movedAssignments.map((m) => ({
        ...m,
        assignmentId: newUuidV7(this.options.clock.nowMs()),
        seatId: newUuidV7(this.options.clock.nowMs()),
        runId: this.currentRunId ?? newUuidV7(this.options.clock.nowMs()),
        examCycleId: params.examCycleId,
        supersedesAssignmentId: prevByApp.get(m.applicantId)?.assignmentId
      }));
      this.currentAssignments = [
        ...(reloc.keptAssignments as StoredAssignment[]),
        ...movedStored
      ];
      const nowIso = this.options.clock.nowIso();
      for (const u of reloc.unallocated) {
        const app = this.applicants.get(u.applicantId);
        this.currentUnallocated.push({
          ...u,
          runId: this.currentRunId ?? newUuidV7(this.options.clock.nowMs()),
          examCycleId: params.examCycleId,
          applicationId: app?.applicationId ?? u.applicantId,
          rollNo: app?.rollNo ?? 'UNKNOWN',
          resolved: false,
          resolvedNote: null,
          resolvedBy: null,
          createdAt: nowIso
        });
      }
      for (const id of reloc.releasedApplicantIds) {
        const prev = prevByApp.get(id);
        if (prev) {
          this.emittedEvents.push(
            buildEventEnvelope({
              type: 'allocation.seat.released.v1',
              producer: 'parikshahub_allocation_svc',
              aggregateId: id,
              aggregateVersion: 1,
              correlationId,
              clock: this.options.clock,
              payload: {
                runId: prev.runId,
                examCycleId: params.examCycleId,
                applicantId: id,
                seatId: prev.seatId,
                centreId: prev.centreId,
                shiftId: prev.shiftId,
                reason: params.reason
              }
            })
          );
        }
      }
      for (const m of movedStored) {
        this.emittedEvents.push(
          buildEventEnvelope({
            type: 'allocation.seat.assigned.v1',
            producer: 'parikshahub_allocation_svc',
            aggregateId: m.applicantId,
            aggregateVersion: 2,
            correlationId,
            clock: this.options.clock,
            payload: {
              runId: m.runId,
              examCycleId: params.examCycleId,
              applicantId: m.applicantId,
              applicationId: m.applicationId,
              rollNo: m.rollNo,
              centreId: m.centreId,
              centreCode: m.centreCode,
              districtCode: m.districtCode,
              shiftId: m.shiftId,
              seatId: m.seatId,
              seatNo: m.seatNo,
              seatClass: m.seatClass,
              overflow: m.overflow,
              supersedesAssignmentId: m.supersedesAssignmentId
            }
          })
        );
      }
      return {
        movedCount: movedStored.length,
        unallocatedCount: reloc.unallocated.length,
        keptCount: reloc.keptAssignments.length
      };
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [
        hashAdvisoryKey(`alloc:${params.examCycleId}`)
      ]);
      await this.ensureNotFrozenOrApproved(params.examCycleId, params.changeRequestId, client);

      await client.query(
        `UPDATE centre_shift_capacity
         SET total_seats = $3,
             ground_seats = LEAST(ground_seats, $3),
             scribe_slots = LEAST(scribe_slots, $3)
         WHERE centre_id = $1 AND shift_id = $2`,
        [params.centreId, params.shiftId, params.newTotalSeats]
      );

      const curAssRes = await client.query<{
        id: string;
        run_id: string;
        applicant_id: string;
        application_id: string;
        roll_no: string;
        centre_id: string;
        centre_code: string;
        district_code: string;
        shift_id: ShiftId;
        seat_id: string;
        seat_no: string;
        seat_class: 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE_ADJACENT';
        overflow: boolean;
        preference_matched: number;
      }>(
        `SELECT a.id, a.run_id, a.applicant_id, a.application_id, a.roll_no, a.centre_id,
                c.centre_code, c.district_code, a.shift_id, a.seat_id, a.seat_no,
                a.seat_class, a.overflow, a.preference_matched
         FROM assignments a JOIN centres c ON c.id = a.centre_id
         WHERE a.exam_cycle_id = $1`,
        [params.examCycleId]
      );
      if (curAssRes.rowCount === 0 || !curAssRes.rows[0]) {
        await client.query('COMMIT');
        return { movedCount: 0, unallocatedCount: 0, keptCount: 0 };
      }
      const runId = curAssRes.rows[0].run_id;
      const prevAssignments: StoredAssignment[] = curAssRes.rows.map((r) => ({
        assignmentId: r.id,
        runId: r.run_id,
        examCycleId: params.examCycleId,
        applicantId: r.applicant_id,
        applicationId: r.application_id,
        rollNo: r.roll_no,
        centreId: r.centre_id,
        centreCode: r.centre_code,
        districtCode: r.district_code,
        shiftId: r.shift_id,
        seatId: r.seat_id,
        seatNo: r.seat_no,
        seatClass: r.seat_class,
        overflow: r.overflow,
        preferenceMatched: r.preference_matched as 0 | 1 | 2 | 3
      }));
      const { applicants, capacities, distances } = await this.loadPgInputs(client, params.examCycleId);
      const appMap = new Map(applicants.map((a) => [a.applicantId, a]));

      const reloc = reduceCentreShiftCapacity(
        prevAssignments,
        appMap,
        capacities,
        params.centreId,
        params.shiftId,
        params.newTotalSeats,
        distances
      );

      if (reloc.releasedApplicantIds.length > 0) {
        await client.query(
          `DELETE FROM assignments WHERE exam_cycle_id = $1 AND applicant_id = ANY($2::uuid[])`,
          [params.examCycleId, reloc.releasedApplicantIds]
        );
      }

      const usedSeatIds = new Set(reloc.keptAssignments.map((k) => (k as StoredAssignment).seatId));
      const seatRows = await client.query<{ id: string; centre_id: string; shift_id: ShiftId; seat_class: string }>(
        `SELECT id, centre_id, shift_id, seat_class FROM seats WHERE exam_cycle_id = $1 ORDER BY centre_id, shift_id, seat_no`,
        [params.examCycleId]
      );
      const freeByCls = new Map<string, string[]>();
      for (const s of seatRows.rows) {
        if (usedSeatIds.has(s.id)) continue;
        const k = `${s.centre_id}:${s.shift_id}:${s.seat_class}`;
        const list = freeByCls.get(k) ?? [];
        list.push(s.id);
        freeByCls.set(k, list);
      }
      const prevByApp = new Map(prevAssignments.map((a) => [a.applicantId, a]));
      const movedStored: StoredAssignment[] = reloc.movedAssignments.map((m) => {
        const list = freeByCls.get(`${m.centreId}:${m.shiftId}:${m.seatClass}`) ?? [];
        const seatId = list.shift() ?? newUuidV7(this.options.clock.nowMs());
        usedSeatIds.add(seatId);
        return {
          ...m,
          assignmentId: newUuidV7(this.options.clock.nowMs()),
          seatId,
          runId,
          examCycleId: params.examCycleId,
          supersedesAssignmentId: prevByApp.get(m.applicantId)?.assignmentId
        };
      });

      const nowIso = this.options.clock.nowIso();
      if (movedStored.length > 0) {
        await this.bulkInsertAssignments(client, movedStored, nowIso);
      }
      await client.query('COMMIT');
      return {
        movedCount: movedStored.length,
        unallocatedCount: reloc.unallocated.length,
        keptCount: reloc.keptAssignments.length
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listAssignments(examCycleId?: string): Promise<StoredAssignment[]> {
    if (!this.options.pool) {
      return examCycleId
        ? this.currentAssignments.filter((a) => a.examCycleId === examCycleId)
        : this.currentAssignments;
    }
    const res = await this.options.pool.query<{
      id: string;
      run_id: string;
      exam_cycle_id: string;
      applicant_id: string;
      application_id: string;
      roll_no: string;
      centre_id: string;
      centre_code: string;
      district_code: string;
      shift_id: ShiftId;
      seat_id: string;
      seat_no: string;
      seat_class: 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE_ADJACENT';
      overflow: boolean;
      preference_matched: number;
    }>(
      `SELECT a.id, a.run_id, a.exam_cycle_id, a.applicant_id, a.application_id, a.roll_no,
              a.centre_id, c.centre_code, c.district_code, a.shift_id, a.seat_id, a.seat_no,
              a.seat_class, a.overflow, a.preference_matched
       FROM assignments a
       JOIN centres c ON c.id = a.centre_id
       ${examCycleId ? 'WHERE a.exam_cycle_id = $1' : ''}
       ORDER BY a.roll_no ASC`,
      examCycleId ? [examCycleId] : []
    );
    return res.rows.map((r) => ({
      assignmentId: r.id,
      runId: r.run_id,
      examCycleId: r.exam_cycle_id,
      applicantId: r.applicant_id,
      applicationId: r.application_id,
      rollNo: r.roll_no,
      centreId: r.centre_id,
      centreCode: r.centre_code,
      districtCode: r.district_code,
      shiftId: r.shift_id,
      seatId: r.seat_id,
      seatNo: r.seat_no,
      seatClass: r.seat_class,
      scribeSlot: r.seat_class === 'SCRIBE_ADJACENT' ? `${r.centre_code}:${r.seat_no}` : null,
      overflow: r.overflow,
      preferenceMatched: r.preference_matched as 0 | 1 | 2 | 3
    }));
  }

  async getRun(runId: string): Promise<AllocationRunSummary> {
    if (!this.options.pool) {
      const r = this.runsById.get(runId);
      if (!r) throw new HttpProblemError({ status: 404, title: 'Run Not Found' });
      return r;
    }
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      input_fingerprint: string;
      output_fingerprint: string;
      assigned_count: number;
      overflow_count: number;
      unallocated_count: number;
      is_current: boolean;
      created_at: Date;
    }>(`SELECT * FROM allocation_runs WHERE id = $1`, [runId]);
    const row = res.rows[0];
    if (!row) throw new HttpProblemError({ status: 404, title: 'Run Not Found' });
    return {
      runId: row.id,
      examCycleId: row.exam_cycle_id,
      inputFingerprint: row.input_fingerprint,
      outputFingerprint: row.output_fingerprint,
      status: 'COMPLETED',
      isCurrent: row.is_current,
      createdAt: row.created_at.toISOString(),
      stats: {
        totalApplicants: row.assigned_count + row.unallocated_count,
        assignedCount: row.assigned_count,
        overflowCount: row.overflow_count,
        unallocatedCount: row.unallocated_count,
        pref1Count: 0,
        pref2Count: 0,
        pref3Count: 0,
        byShift: { SHIFT_1: 0, SHIFT_2: 0, SHIFT_3: 0 }
      }
    };
  }

  async listRuns(examCycleId?: string): Promise<AllocationRunSummary[]> {
    if (!this.options.pool) {
      const all = Array.from(this.runsById.values());
      return examCycleId ? all.filter((r) => r.examCycleId === examCycleId) : all;
    }
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      input_fingerprint: string;
      output_fingerprint: string;
      assigned_count: number;
      overflow_count: number;
      unallocated_count: number;
      is_current: boolean;
      created_at: Date;
    }>(
      `SELECT * FROM allocation_runs ${examCycleId ? 'WHERE exam_cycle_id = $1' : ''} ORDER BY created_at DESC`,
      examCycleId ? [examCycleId] : []
    );
    return res.rows.map((row) => ({
      runId: row.id,
      examCycleId: row.exam_cycle_id,
      inputFingerprint: row.input_fingerprint,
      outputFingerprint: row.output_fingerprint,
      status: 'COMPLETED',
      isCurrent: row.is_current,
      createdAt: row.created_at.toISOString(),
      stats: {
        totalApplicants: row.assigned_count + row.unallocated_count,
        assignedCount: row.assigned_count,
        overflowCount: row.overflow_count,
        unallocatedCount: row.unallocated_count,
        pref1Count: 0,
        pref2Count: 0,
        pref3Count: 0,
        byShift: { SHIFT_1: 0, SHIFT_2: 0, SHIFT_3: 0 }
      }
    }));
  }

  async getFairnessReport(examCycleId: string): Promise<FairnessReport> {
    if (!this.options.pool) {
      return computeFairnessReport(
        this.currentAssignments.filter((a) => a.examCycleId === examCycleId),
        this.applicants,
        this.currentUnallocated.filter((u) => u.examCycleId === examCycleId),
        Array.from(this.capacities.values())
      );
    }
    const client = await this.options.pool.connect();
    try {
      const { applicants, capacities } = await this.loadPgInputs(client, examCycleId);
      const assignments = await this.listAssignments(examCycleId);
      const unallocRes = await client.query<{ applicant_id: string }>(
        `SELECT applicant_id FROM unallocated_candidates WHERE exam_cycle_id = $1 AND resolved = FALSE`,
        [examCycleId]
      );
      const unallocated: UnallocatedOutput[] = unallocRes.rows.map((r) => ({
        applicantId: r.applicant_id,
        reason: 'NO_CAPACITY_AVAILABLE'
      }));
      return computeFairnessReport(
        assignments,
        new Map(applicants.map((a) => [a.applicantId, a])),
        unallocated,
        capacities
      );
    } finally {
      client.release();
    }
  }

  async getWorklist(examCycleId: string) {
    const assignments = await this.listAssignments(examCycleId);
    const overflow = assignments.filter((a) => a.overflow);
    let unallocated: UnallocatedWorklistItem[];
    if (!this.options.pool) {
      unallocated = this.currentUnallocated.filter((u) => u.examCycleId === examCycleId);
    } else {
      const res = await this.options.pool.query<{
        run_id: string;
        exam_cycle_id: string;
        applicant_id: string;
        application_id: string;
        roll_no: string;
        reason: 'NO_CAPACITY_AVAILABLE';
        resolved: boolean;
        resolved_note: string | null;
        resolved_by: string | null;
        created_at: Date;
      }>(
        `SELECT * FROM unallocated_candidates WHERE exam_cycle_id = $1 ORDER BY created_at DESC`,
        [examCycleId]
      );
      unallocated = res.rows.map((r) => ({
        runId: r.run_id,
        examCycleId: r.exam_cycle_id,
        applicantId: r.applicant_id,
        applicationId: r.application_id,
        rollNo: r.roll_no,
        reason: r.reason,
        resolved: r.resolved,
        resolvedNote: r.resolved_note,
        resolvedBy: r.resolved_by,
        createdAt: r.created_at.toISOString()
      }));
    }
    return { overflow, unallocated };
  }

  async resolveWorklistItem(
    applicantId: string,
    note: string,
    actorId: string
  ): Promise<void> {
    if (!this.options.pool) {
      for (const u of this.currentUnallocated) {
        if (u.applicantId === applicantId) {
          u.resolved = true;
          u.resolvedNote = note;
          u.resolvedBy = actorId;
        }
      }
      return;
    }
    await this.options.pool.query(
      `UPDATE unallocated_candidates SET resolved = TRUE, resolved_note = $2, resolved_by = $3
       WHERE applicant_id = $1`,
      [applicantId, note, actorId]
    );
  }

  async diffRuns(runAId: string, runBId: string): Promise<RunDiffResult> {
    if (!this.options.pool) {
      const a = this.assignmentsByRun.get(runAId);
      const b = this.assignmentsByRun.get(runBId);
      if (!a || !b) {
        throw new HttpProblemError({ status: 404, title: 'Run Not Found For Diff' });
      }
      return computeRunDiff(runAId, a, runBId, b);
    }

    const pool = this.options.pool;
    const loadRun = async (id: string): Promise<SeatAssignmentOutput[]> => {
      const res = await pool.query<{
        applicant_id: string;
        application_id: string;
        roll_no: string;
        centre_id: string;
        centre_code: string;
        district_code: string;
        shift_id: ShiftId;
        seat_no: string;
        seat_class: 'STANDARD' | 'GROUND_FLOOR' | 'SCRIBE_ADJACENT';
        overflow: boolean;
        preference_matched: number;
      }>(
        `SELECT s.applicant_id, s.application_id, s.roll_no, s.centre_id,
                c.centre_code, c.district_code, s.shift_id, s.seat_no,
                s.seat_class, s.overflow, s.preference_matched
         FROM assignments_staging s
         JOIN centres c ON c.id = s.centre_id
         WHERE s.run_id = $1`,
        [id]
      );
      return res.rows.map((r) => ({
        applicantId: r.applicant_id,
        applicationId: r.application_id,
        rollNo: r.roll_no,
        centreId: r.centre_id,
        centreCode: r.centre_code,
        districtCode: r.district_code,
        shiftId: r.shift_id,
        seatNo: r.seat_no,
        seatClass: r.seat_class,
        overflow: r.overflow,
        preferenceMatched: r.preference_matched as 0 | 1 | 2 | 3
      }));
    };

    const [a, b] = await Promise.all([loadRun(runAId), loadRun(runBId)]);
    return computeRunDiff(runAId, a, runBId, b);
  }

  async exportAssignmentsCsv(examCycleId?: string): Promise<string> {
    const rows = await this.listAssignments(examCycleId);
    const header =
      'rollNo,applicantId,centreCode,districtCode,shiftId,seatNo,seatClass,scribeSlot,overflow,preferenceMatched';
    const lines = rows.map((r) =>
      [
        csvCell(r.rollNo),
        csvCell(r.applicantId),
        csvCell(r.centreCode),
        csvCell(r.districtCode),
        csvCell(r.shiftId),
        csvCell(r.seatNo),
        csvCell(r.seatClass),
        csvCell(r.scribeSlot ?? ''),
        csvCell(r.overflow),
        csvCell(r.preferenceMatched)
      ].join(',')
    );
    return [header, ...lines].join('\n');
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

  async checkInvariants(): Promise<{
    algorithmVersion: string;
    ok: boolean;
    checks: Array<{ name: string; ok: boolean }>;
  }> {
    if (!this.options.pool) {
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
        algorithmVersion: ALLOCATION_ALGO_VERSION,
        ok: !duplicateApplicant && !duplicateSeat && !capacityBreach,
        checks: [
          { name: 'no_candidate_double_seated', ok: !duplicateApplicant },
          { name: 'no_seat_double_booked', ok: !duplicateSeat },
          { name: 'no_centre_shift_over_capacity', ok: !capacityBreach }
        ]
      };
    }

    const res = await this.options.pool.query<{
      dup_applicant: string;
      dup_seat: string;
      over_cap: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM (
          SELECT applicant_id, exam_cycle_id FROM assignments GROUP BY applicant_id, exam_cycle_id HAVING COUNT(*) > 1
        ) a)::text AS dup_applicant,
        (SELECT COUNT(*) FROM (
          SELECT seat_id FROM assignments GROUP BY seat_id HAVING COUNT(*) > 1
        ) s)::text AS dup_seat,
        (SELECT COUNT(*) FROM (
          SELECT a.centre_id, a.shift_id
          FROM assignments a
          JOIN centre_shift_capacity c ON c.centre_id = a.centre_id AND c.shift_id = a.shift_id
          GROUP BY a.centre_id, a.shift_id, c.total_seats
          HAVING COUNT(*) > c.total_seats
        ) cap)::text AS over_cap
    `);
    const row = res.rows[0];
    const noDupCand = (row?.dup_applicant ?? '0') === '0';
    const noDupSeat = (row?.dup_seat ?? '0') === '0';
    const noOverCap = (row?.over_cap ?? '0') === '0';
    return {
      algorithmVersion: ALLOCATION_ALGO_VERSION,
      ok: noDupCand && noDupSeat && noOverCap,
      checks: [
        { name: 'no_candidate_double_seated', ok: noDupCand },
        { name: 'no_seat_double_booked', ok: noDupSeat },
        { name: 'no_centre_shift_over_capacity', ok: noOverCap }
      ]
    };
  }
}
