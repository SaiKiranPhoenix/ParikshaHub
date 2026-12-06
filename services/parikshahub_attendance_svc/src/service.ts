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

export type ShiftId = 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
export type AttendanceStatus = 'PRESENT' | 'ABSENT';

export interface RawAttendanceSyncEvent {
  examCycleId: string;
  centreId: string;
  shiftId: ShiftId;
  applicantId: string;
  status: AttendanceStatus;
  eventTime: string;
  centreSeq: number;
}

export interface FoldedAttendance {
  examCycleId: string;
  centreId: string;
  shiftId: ShiftId;
  applicantId: string;
  status: AttendanceStatus;
  eventTime: string;
  eventTimeMs: number;
  centreSeq: number;
}

export interface AttendanceAnomalyRecord {
  id: string;
  examCycleId: string;
  centreId: string;
  shiftId: ShiftId;
  applicantId: string;
  sheetId: string | null;
  anomalyType: 'WRONG_CENTRE_SHIFT' | 'SHEET_FOR_ABSENT';
  status: 'OPEN' | 'CLEARED' | 'WAIVED';
  detail: string;
  createdAt: string;
}

function strField(obj: Record<string, unknown>, key: string, fallback = ''): string {
  const v = obj[key];
  return typeof v === 'string' ? v : fallback;
}

export function parseIsoToMs(iso: string): number {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(
      iso
    );
  if (!m) return 0;
  const baseMs = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    Number((m[7] ?? '0').slice(0, 3).padEnd(3, '0'))
  );
  if (!m[8]) return baseMs;
  const sign = m[8] === '+' ? 1 : -1;
  const offsetMs = (Number(m[9]) * 60 + Number(m[10])) * 60_000;
  // Offset +05:30 means UTC = local - 05:30
  return baseMs - sign * offsetMs;
}

/**
 * Pure deterministic D-19 fold rule: compare by (eventTimeMs, centreSeq); on exact tie PRESENT wins.
 */
export function shouldReplaceAttendance(
  current: FoldedAttendance | undefined,
  incoming: FoldedAttendance
): boolean {
  if (!current) return true;
  if (incoming.eventTimeMs !== current.eventTimeMs) {
    return incoming.eventTimeMs > current.eventTimeMs;
  }
  if (incoming.centreSeq !== current.centreSeq) {
    return incoming.centreSeq > current.centreSeq;
  }
  return current.status !== 'PRESENT' && incoming.status === 'PRESENT';
}

export class AttendanceService {
  private readonly rawDedupe = new Set<string>();
  private readonly rawEvents: RawAttendanceSyncEvent[] = [];
  private readonly currentByKey = new Map<string, FoldedAttendance>();
  private readonly allocatedRoster = new Map<string, { centreId: string; shiftId: ShiftId }>();
  private readonly anomalies = new Map<string, AttendanceAnomalyRecord>();
  private readonly withheldSheets = new Map<
    string,
    { sheetId: string; centreId: string; shiftId: ShiftId; examCycleId: string }
  >();
  private readonly closedShifts = new Map<
    string,
    { presentCount: number; absentCount: number; waived: boolean; waiverReason?: string; closedAt: string }
  >();
  private readonly outbox: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      pool?: Pool;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getOutbox(): readonly EventEnvelope[] {
    return this.outbox;
  }

  getAnomalies(): AttendanceAnomalyRecord[] {
    return Array.from(this.anomalies.values());
  }

  upsertAllocatedSeat(params: {
    examCycleId: string;
    applicantId: string;
    centreId: string;
    shiftId: ShiftId;
  }): void {
    this.allocatedRoster.set(`${params.examCycleId}:${params.applicantId}`, {
      centreId: params.centreId,
      shiftId: params.shiftId
    });
  }

  private key(examCycleId: string, centreId: string, shiftId: ShiftId, applicantId: string): string {
    return `${examCycleId}:${centreId}:${shiftId}:${applicantId}`;
  }

  ingestSyncBatch(events: readonly RawAttendanceSyncEvent[], correlationId: string): number {
    let changed = 0;
    for (const ev of events) {
      const dedupeKey = `${ev.centreId}:${ev.shiftId}:${ev.applicantId}:${String(ev.centreSeq)}:${ev.status}:${ev.eventTime}`;
      if (this.rawDedupe.has(dedupeKey)) continue;
      this.rawDedupe.add(dedupeKey);
      this.rawEvents.push(ev);

      // ATT-04: validate candidate belongs to centre-shift if roster populated
      const expectedRoster = this.allocatedRoster.get(`${ev.examCycleId}:${ev.applicantId}`);
      if (
        expectedRoster &&
        (expectedRoster.centreId !== ev.centreId || expectedRoster.shiftId !== ev.shiftId)
      ) {
        const aId = newUuidV7(this.options.clock.nowMs());
        this.anomalies.set(aId, {
          id: aId,
          examCycleId: ev.examCycleId,
          centreId: ev.centreId,
          shiftId: ev.shiftId,
          applicantId: ev.applicantId,
          sheetId: null,
          anomalyType: 'WRONG_CENTRE_SHIFT',
          status: 'OPEN',
          detail: `Expected ${expectedRoster.centreId}/${expectedRoster.shiftId}, got ${ev.centreId}/${ev.shiftId}`,
          createdAt: this.options.clock.nowIso()
        });
      }

      const candidate: FoldedAttendance = {
        ...ev,
        eventTimeMs: parseIsoToMs(ev.eventTime)
      };
      const k = this.key(ev.examCycleId, ev.centreId, ev.shiftId, ev.applicantId);
      const existing = this.currentByKey.get(k);
      if (shouldReplaceAttendance(existing, candidate)) {
        const statusChanged = !existing || existing.status !== candidate.status;
        this.currentByKey.set(k, candidate);
        if (statusChanged) {
          changed += 1;
          this.outbox.push(
            buildEventEnvelope({
              type: 'attendance.candidate.marked.v1',
              producer: 'parikshahub_attendance_svc',
              aggregateId: ev.applicantId,
              aggregateVersion: this.outbox.length + 1,
              correlationId,
              clock: this.options.clock,
              payload: {
                examCycleId: ev.examCycleId,
                centreId: ev.centreId,
                shiftId: ev.shiftId,
                applicantId: ev.applicantId,
                status: ev.status,
                eventTime: ev.eventTime,
                centreSeq: ev.centreSeq
              }
            })
          );
        }

        if (ev.status === 'PRESENT') {
          this.withheldSheets.delete(`${ev.examCycleId}:${ev.applicantId}`);
          for (const a of this.anomalies.values()) {
            if (
              a.examCycleId === ev.examCycleId &&
              a.applicantId === ev.applicantId &&
              a.anomalyType === 'SHEET_FOR_ABSENT' &&
              a.status === 'OPEN'
            ) {
              a.status = 'CLEARED';
            }
          }
        }
      }
    }
    return changed;
  }

  async ingestSyncBatchAsync(
    events: readonly RawAttendanceSyncEvent[],
    correlationId: string,
    opts: { overrideReason?: string; actorId?: string } = {}
  ): Promise<number> {
    if (!this.options.pool) return this.ingestSyncBatch(events, correlationId);

    const client = await this.options.pool.connect();
    let changed = 0;
    try {
      await client.query('BEGIN');
      for (const ev of events) {
        const insEv = await client.query<{ id: string }>(
          `INSERT INTO attendance_events (
            id, exam_cycle_id, centre_id, shift_id, applicant_id, status,
            event_time, centre_seq, received_at, override_reason, actor_id
          ) VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9::timestamptz,$10,$11)
          ON CONFLICT (centre_id, shift_id, applicant_id, centre_seq) DO NOTHING
          RETURNING id`,
          [
            newUuidV7(this.options.clock.nowMs()),
            ev.examCycleId,
            ev.centreId,
            ev.shiftId,
            ev.applicantId,
            ev.status,
            ev.eventTime,
            ev.centreSeq,
            this.options.clock.nowIso(),
            opts.overrideReason ?? null,
            opts.actorId ?? null
          ]
        );
        if (!insEv.rowCount || insEv.rowCount === 0) continue;

        changed += await this.applyFoldedEventPg(client, ev, correlationId);
      }
      await client.query('COMMIT');
      return changed;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  private async applyFoldedEventPg(
    client: PoolClient,
    ev: RawAttendanceSyncEvent,
    correlationId: string
  ): Promise<number> {
    const rosterRes = await client.query<{ centre_id: string; shift_id: ShiftId }>(
      `SELECT centre_id, shift_id FROM allocated_roster_replica WHERE applicant_id = $1 AND exam_cycle_id = $2`,
      [ev.applicantId, ev.examCycleId]
    );
    const expRoster = rosterRes.rows[0];
    if (expRoster && (expRoster.centre_id !== ev.centreId || expRoster.shift_id !== ev.shiftId)) {
      await client.query(
        `INSERT INTO attendance_anomalies (
          id, exam_cycle_id, centre_id, shift_id, applicant_id, sheet_id,
          anomaly_type, status, detail, created_at
        ) VALUES ($1,$2,$3,$4,$5,NULL,'WRONG_CENTRE_SHIFT','OPEN',$6,$7::timestamptz)`,
        [
          newUuidV7(this.options.clock.nowMs()),
          ev.examCycleId,
          ev.centreId,
          ev.shiftId,
          ev.applicantId,
          `Expected ${expRoster.centre_id}/${expRoster.shift_id}, got ${ev.centreId}/${ev.shiftId}`,
          this.options.clock.nowIso()
        ]
      );
    }

    const curRes = await client.query<{
      status: AttendanceStatus;
      event_time_ms: string;
      centre_seq: string;
    }>(
      `SELECT status,
              (EXTRACT(EPOCH FROM event_time) * 1000)::bigint::text AS event_time_ms,
              centre_seq::text
       FROM attendance_current
       WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3 AND applicant_id = $4
       FOR UPDATE`,
      [ev.examCycleId, ev.centreId, ev.shiftId, ev.applicantId]
    );

    const curRow = curRes.rows[0];
    const currentFold: FoldedAttendance | undefined = curRow
      ? {
          examCycleId: ev.examCycleId,
          centreId: ev.centreId,
          shiftId: ev.shiftId,
          applicantId: ev.applicantId,
          status: curRow.status,
          eventTime: ev.eventTime,
          eventTimeMs: Number(curRow.event_time_ms),
          centreSeq: Number(curRow.centre_seq)
        }
      : undefined;

    const incomingFold: FoldedAttendance = {
      ...ev,
      eventTimeMs: parseIsoToMs(ev.eventTime)
    };

    if (!shouldReplaceAttendance(currentFold, incomingFold)) {
      return 0;
    }

    const statusChanged = !currentFold || currentFold.status !== incomingFold.status;
    await client.query(
      `INSERT INTO attendance_current (
        exam_cycle_id, centre_id, shift_id, applicant_id, status, event_time, centre_seq
      ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7)
      ON CONFLICT (exam_cycle_id, centre_id, shift_id, applicant_id) DO UPDATE SET
        status = EXCLUDED.status,
        event_time = EXCLUDED.event_time,
        centre_seq = EXCLUDED.centre_seq`,
      [
        ev.examCycleId,
        ev.centreId,
        ev.shiftId,
        ev.applicantId,
        ev.status,
        ev.eventTime,
        ev.centreSeq
      ]
    );

    if (statusChanged) {
      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'attendance.candidate.marked.v1',
          producer: 'parikshahub_attendance_svc',
          aggregateId: ev.applicantId,
          aggregateVersion: Math.max(1, ev.centreSeq),
          correlationId,
          clock: this.options.clock,
          payload: {
            examCycleId: ev.examCycleId,
            centreId: ev.centreId,
            shiftId: ev.shiftId,
            applicantId: ev.applicantId,
            status: ev.status,
            eventTime: ev.eventTime,
            centreSeq: ev.centreSeq
          }
        })
      );
    }

    if (ev.status === 'PRESENT') {
      await client.query(
        `UPDATE attendance_anomalies
         SET status = 'CLEARED', resolved_at = $3::timestamptz
         WHERE exam_cycle_id = $1 AND applicant_id = $2 AND anomaly_type = 'SHEET_FOR_ABSENT' AND status = 'OPEN'`,
        [ev.examCycleId, ev.applicantId, this.options.clock.nowIso()]
      );
    }

    return statusChanged ? 1 : 0;
  }

  evaluateScannedSheet(
    params: { examCycleId: string; sheetId: string; applicantId: string; centreId: string; shiftId: ShiftId },
    correlationId: string
  ): { allowed: boolean; reason?: 'ABSENT_CANDIDATE' } {
    const status = this.getStatus(params.examCycleId, params.centreId, params.shiftId, params.applicantId);
    if (status === 'ABSENT') {
      this.withheldSheets.set(`${params.examCycleId}:${params.applicantId}`, {
        sheetId: params.sheetId,
        centreId: params.centreId,
        shiftId: params.shiftId,
        examCycleId: params.examCycleId
      });
      const aId = newUuidV7(this.options.clock.nowMs());
      this.anomalies.set(aId, {
        id: aId,
        examCycleId: params.examCycleId,
        centreId: params.centreId,
        shiftId: params.shiftId,
        applicantId: params.applicantId,
        sheetId: params.sheetId,
        anomalyType: 'SHEET_FOR_ABSENT',
        status: 'OPEN',
        detail: `Scanned sheet ${params.sheetId} stored while attendance is ABSENT`,
        createdAt: this.options.clock.nowIso()
      });
      this.outbox.push(
        buildEventEnvelope({
          type: 'attendance.anomaly.sheet-for-absent.v1',
          producer: 'parikshahub_attendance_svc',
          aggregateId: params.sheetId,
          aggregateVersion: this.outbox.length + 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            examCycleId: params.examCycleId,
            sheetId: params.sheetId,
            applicantId: params.applicantId,
            centreId: params.centreId,
            shiftId: params.shiftId,
            detectedAt: this.options.clock.nowIso()
          }
        })
      );
      return { allowed: false, reason: 'ABSENT_CANDIDATE' };
    }
    this.withheldSheets.delete(`${params.examCycleId}:${params.applicantId}`);
    return { allowed: true };
  }

  async consumeBrokerEvent(rawEvent: unknown): Promise<{ handled: boolean; deduped: boolean }> {
    const parsed = EventEnvelopeSchema.safeParse(rawEvent);
    if (!parsed.success) return { handled: false, deduped: false };
    const env = parsed.data;
    const p = env.payload;

    if (!this.options.pool) {
      if (env.type === 'allocation.seat.assigned.v1') {
        this.upsertAllocatedSeat({
          examCycleId: strField(p, 'examCycleId'),
          applicantId: strField(p, 'applicantId'),
          centreId: strField(p, 'centreId'),
          shiftId: strField(p, 'shiftId', 'SHIFT_1') as ShiftId
        });
      } else if (env.type === 'scanning.sheet.stored.v1') {
        this.evaluateScannedSheet(
          {
            examCycleId: strField(p, 'examCycleId'),
            sheetId: strField(p, 'sheetId'),
            applicantId: strField(p, 'applicantId'),
            centreId: strField(p, 'centreId'),
            shiftId: strField(p, 'shiftId', 'SHIFT_1') as ShiftId
          },
          env.correlationId
        );
      }
      return { handled: true, deduped: false };
    }

    const client = await this.options.pool.connect();
    let res: { processed: boolean; duplicate: boolean };
    try {
      await client.query('BEGIN');
      res = await consumeIdempotently(
        client,
        { eventId: env.id, consumer: 'attendance_svc', clock: this.options.clock },
        async () => {
          const nowIso = this.options.clock.nowIso();
          if (env.type === 'allocation.seat.assigned.v1') {
            await client.query(
              `INSERT INTO allocated_roster_replica (
                applicant_id, exam_cycle_id, centre_id, shift_id, updated_at
              ) VALUES ($1,$2,$3,$4,$5::timestamptz)
              ON CONFLICT (applicant_id, exam_cycle_id) DO UPDATE SET
                centre_id = EXCLUDED.centre_id,
                shift_id = EXCLUDED.shift_id,
                updated_at = EXCLUDED.updated_at`,
              [strField(p, 'applicantId'), strField(p, 'examCycleId'), strField(p, 'centreId'), strField(p, 'shiftId', 'SHIFT_1'), nowIso]
            );
          } else if (env.type === 'scanning.sheet.stored.v1') {
            const examCycleId = strField(p, 'examCycleId');
            const centreId = strField(p, 'centreId');
            const shiftId = strField(p, 'shiftId', 'SHIFT_1') as ShiftId;
            const applicantId = strField(p, 'applicantId');
            const sheetId = strField(p, 'sheetId');
            const cur = await client.query<{ status: AttendanceStatus }>(
              `SELECT status FROM attendance_current
               WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3 AND applicant_id = $4`,
              [examCycleId, centreId, shiftId, applicantId]
            );
            if (cur.rows[0]?.status === 'ABSENT') {
              await client.query(
                `INSERT INTO attendance_anomalies (
                  id, exam_cycle_id, centre_id, shift_id, applicant_id, sheet_id,
                  anomaly_type, status, detail, created_at
                ) VALUES ($1,$2,$3,$4,$5,$6,'SHEET_FOR_ABSENT','OPEN','Sheet stored while candidate ABSENT',$7::timestamptz)`,
                [newUuidV7(this.options.clock.nowMs()), examCycleId, centreId, shiftId, applicantId, sheetId, nowIso]
              );
              await enqueueOutboxEvent(
                client,
                buildEventEnvelope({
                  type: 'attendance.anomaly.sheet-for-absent.v1',
                  producer: 'parikshahub_attendance_svc',
                  aggregateId: sheetId,
                  aggregateVersion: 1,
                  correlationId: env.correlationId,
                  clock: this.options.clock,
                  payload: { examCycleId, sheetId, applicantId, centreId, shiftId, detectedAt: nowIso }
                })
              );
            }
          }
        }
      );
      await client.query('COMMIT');
      return { handled: true, deduped: res.duplicate };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  isSheetWithheld(examCycleId: string, applicantId: string): boolean {
    return this.withheldSheets.has(`${examCycleId}:${applicantId}`);
  }

  getStatus(
    examCycleId: string,
    centreId: string,
    shiftId: ShiftId,
    applicantId: string
  ): AttendanceStatus | null {
    return this.currentByKey.get(this.key(examCycleId, centreId, shiftId, applicantId))?.status ?? null;
  }

  async overrideAttendanceAsync(
    params: {
      examCycleId: string;
      centreId: string;
      shiftId: ShiftId;
      applicantId: string;
      status: AttendanceStatus;
      reason: string;
      actorId: string;
    },
    correlationId: string
  ): Promise<{ changed: number }> {
    const nowIso = this.options.clock.nowIso();
    let nextSeq = 1_000_000;
    if (this.options.pool) {
      const mRes = await this.options.pool.query<{ max_seq: string | null }>(
        `SELECT COALESCE(MAX(centre_seq), 0)::text AS max_seq FROM attendance_events
         WHERE centre_id = $1 AND shift_id = $2 AND applicant_id = $3`,
        [params.centreId, params.shiftId, params.applicantId]
      );
      nextSeq = Number(mRes.rows[0]?.max_seq ?? '0') + 1;
    } else {
      for (const e of this.rawEvents) {
        if (
          e.centreId === params.centreId &&
          e.shiftId === params.shiftId &&
          e.applicantId === params.applicantId &&
          e.centreSeq >= nextSeq
        ) {
          nextSeq = e.centreSeq + 1;
        }
      }
    }

    const changed = await this.ingestSyncBatchAsync(
      [
        {
          examCycleId: params.examCycleId,
          centreId: params.centreId,
          shiftId: params.shiftId,
          applicantId: params.applicantId,
          status: params.status,
          eventTime: nowIso,
          centreSeq: nextSeq
        }
      ],
      correlationId,
      { overrideReason: params.reason, actorId: params.actorId }
    );
    return { changed };
  }

  closeCentreShift(
    examCycleId: string,
    centreId: string,
    shiftId: ShiftId,
    correlationId: string,
    options: { waived?: boolean; waiverReason?: string } = {}
  ): { presentCount: number; absentCount: number; waived: boolean; closedAt: string } {
    if (!options.waived) {
      const hasOpen = Array.from(this.anomalies.values()).some(
        (a) =>
          a.examCycleId === examCycleId &&
          a.centreId === centreId &&
          a.shiftId === shiftId &&
          a.status === 'OPEN'
      );
      if (hasOpen) {
        throw new HttpProblemError({
          status: 409,
          title: 'Open Attendance Anomalies Present',
          detail: 'Resolve open anomalies or pass waive=true with waiverReason'
        });
      }
    }
    let presentCount = 0;
    let absentCount = 0;
    for (const rec of this.currentByKey.values()) {
      if (rec.examCycleId === examCycleId && rec.centreId === centreId && rec.shiftId === shiftId) {
        if (rec.status === 'PRESENT') presentCount += 1;
        else absentCount += 1;
      }
    }
    const closedAt = this.options.clock.nowIso();
    const shiftKey = `${examCycleId}:${centreId}:${shiftId}`;
    const closure = {
      presentCount,
      absentCount,
      waived: Boolean(options.waived),
      waiverReason: options.waiverReason,
      closedAt
    };
    this.closedShifts.set(shiftKey, closure);

    this.outbox.push(
      buildEventEnvelope({
        type: 'attendance.centre-shift.closed.v1',
        producer: 'parikshahub_attendance_svc',
        aggregateId: newUuidV7(this.options.clock.nowMs()),
        aggregateVersion: this.outbox.length + 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          examCycleId,
          centreId,
          shiftId,
          presentCount,
          absentCount,
          closedAt
        }
      })
    );
    return closure;
  }

  async closeCentreShiftAsync(
    params: {
      examCycleId: string;
      centreId: string;
      shiftId: ShiftId;
      waive?: boolean;
      waiverReason?: string;
      actorId?: string;
    },
    correlationId: string
  ) {
    if (!this.options.pool) {
      return this.closeCentreShift(
        params.examCycleId,
        params.centreId,
        params.shiftId,
        correlationId,
        { waived: params.waive, waiverReason: params.waiverReason }
      );
    }

    const client = await this.options.pool.connect();
    try {
      await client.query('BEGIN');
      if (!params.waive) {
        const anomRes = await client.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM attendance_anomalies
           WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3 AND status = 'OPEN'`,
          [params.examCycleId, params.centreId, params.shiftId]
        );
        if (Number(anomRes.rows[0]?.cnt ?? '0') > 0) {
          throw new HttpProblemError({
            status: 409,
            title: 'Open Attendance Anomalies Present',
            detail: 'Resolve open anomalies or pass waive=true with waiverReason'
          });
        }
      }

      const cntRes = await client.query<{ present_cnt: string; absent_cnt: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'PRESENT')::text AS present_cnt,
           COUNT(*) FILTER (WHERE status = 'ABSENT')::text AS absent_cnt
         FROM attendance_current
         WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3`,
        [params.examCycleId, params.centreId, params.shiftId]
      );
      const presentCount = Number(cntRes.rows[0]?.present_cnt ?? '0');
      const absentCount = Number(cntRes.rows[0]?.absent_cnt ?? '0');
      const closedAt = this.options.clock.nowIso();

      if (params.waive) {
        await client.query(
          `UPDATE attendance_anomalies SET status = 'WAIVED', resolved_at = $4::timestamptz
           WHERE exam_cycle_id = $1 AND centre_id = $2 AND shift_id = $3 AND status = 'OPEN'`,
          [params.examCycleId, params.centreId, params.shiftId, closedAt]
        );
      }

      await client.query(
        `INSERT INTO centre_shift_closures (
          exam_cycle_id, centre_id, shift_id, present_count, absent_count,
          closed_at, waived, waiver_reason, waived_by
        ) VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,$9)
        ON CONFLICT (exam_cycle_id, centre_id, shift_id) DO UPDATE SET
          present_count = EXCLUDED.present_count,
          absent_count = EXCLUDED.absent_count,
          closed_at = EXCLUDED.closed_at,
          waived = EXCLUDED.waived,
          waiver_reason = EXCLUDED.waiver_reason,
          waived_by = EXCLUDED.waived_by`,
        [
          params.examCycleId,
          params.centreId,
          params.shiftId,
          presentCount,
          absentCount,
          closedAt,
          Boolean(params.waive),
          params.waiverReason ?? null,
          params.actorId ?? null
        ]
      );

      await enqueueOutboxEvent(
        client,
        buildEventEnvelope({
          type: 'attendance.centre-shift.closed.v1',
          producer: 'parikshahub_attendance_svc',
          aggregateId: params.centreId,
          aggregateVersion: 1,
          correlationId,
          clock: this.options.clock,
          payload: {
            examCycleId: params.examCycleId,
            centreId: params.centreId,
            shiftId: params.shiftId,
            presentCount,
            absentCount,
            closedAt
          }
        })
      );

      await client.query('COMMIT');
      return {
        presentCount,
        absentCount,
        waived: Boolean(params.waive),
        closedAt
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getStatsAsync(examCycleId: string, centreId?: string) {
    if (!this.options.pool) {
      const grouped = new Map<
        string,
        { centreId: string; shiftId: ShiftId; presentCount: number; absentCount: number }
      >();
      for (const r of this.currentByKey.values()) {
        if (r.examCycleId !== examCycleId) continue;
        if (centreId && r.centreId !== centreId) continue;
        const gk = `${r.centreId}:${r.shiftId}`;
        const entry = grouped.get(gk) ?? {
          centreId: r.centreId,
          shiftId: r.shiftId,
          presentCount: 0,
          absentCount: 0
        };
        if (r.status === 'PRESENT') entry.presentCount += 1;
        else entry.absentCount += 1;
        grouped.set(gk, entry);
      }
      return { examCycleId, stats: Array.from(grouped.values()) };
    }

    const res = await this.options.pool.query<{
      centre_id: string;
      shift_id: ShiftId;
      present_cnt: string;
      absent_cnt: string;
    }>(
      `SELECT centre_id, shift_id,
              COUNT(*) FILTER (WHERE status = 'PRESENT')::text AS present_cnt,
              COUNT(*) FILTER (WHERE status = 'ABSENT')::text AS absent_cnt
       FROM attendance_current
       WHERE exam_cycle_id = $1 ${centreId ? 'AND centre_id = $2' : ''}
       GROUP BY centre_id, shift_id
       ORDER BY centre_id, shift_id`,
      centreId ? [examCycleId, centreId] : [examCycleId]
    );
    return {
      examCycleId,
      stats: res.rows.map((r) => ({
        centreId: r.centre_id,
        shiftId: r.shift_id,
        presentCount: Number(r.present_cnt),
        absentCount: Number(r.absent_cnt)
      }))
    };
  }

  async getAnomaliesAsync(examCycleId: string): Promise<AttendanceAnomalyRecord[]> {
    if (!this.options.pool) {
      return Array.from(this.anomalies.values()).filter((a) => a.examCycleId === examCycleId);
    }
    const res = await this.options.pool.query<{
      id: string;
      exam_cycle_id: string;
      centre_id: string;
      shift_id: ShiftId;
      applicant_id: string;
      sheet_id: string | null;
      anomaly_type: AttendanceAnomalyRecord['anomalyType'];
      status: AttendanceAnomalyRecord['status'];
      detail: string | null;
      created_at: Date;
    }>(`SELECT * FROM attendance_anomalies WHERE exam_cycle_id = $1 ORDER BY created_at DESC`, [
      examCycleId
    ]);
    return res.rows.map((r) => ({
      id: r.id,
      examCycleId: r.exam_cycle_id,
      centreId: r.centre_id,
      shiftId: r.shift_id,
      applicantId: r.applicant_id,
      sheetId: r.sheet_id,
      anomalyType: r.anomaly_type,
      status: r.status,
      detail: r.detail ?? '',
      createdAt: r.created_at.toISOString()
    }));
  }

  isCentreShiftClosed(examCycleId: string, centreId: string, shiftId: ShiftId): boolean {
    return this.closedShifts.has(`${examCycleId}:${centreId}:${shiftId}`);
  }

  async checkInvariantsAsync() {
    if (!this.options.pool) {
      return {
        ok: true,
        checks: [{ name: 'deterministic_fold', ok: true }]
      };
    }
    const res = await this.options.pool.query<{ missing_cur: string }>(`
      SELECT COUNT(*)::text AS missing_cur
      FROM (SELECT DISTINCT exam_cycle_id, centre_id, shift_id, applicant_id FROM attendance_events) e
      WHERE NOT EXISTS (
        SELECT 1 FROM attendance_current c
        WHERE c.exam_cycle_id = e.exam_cycle_id
          AND c.centre_id = e.centre_id
          AND c.shift_id = e.shift_id
          AND c.applicant_id = e.applicant_id
      )
    `);
    const ok = (res.rows[0]?.missing_cur ?? '0') === '0';
    return {
      ok,
      checks: [{ name: 'deterministic_fold', ok }]
    };
  }
}
