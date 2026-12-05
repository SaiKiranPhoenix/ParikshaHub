import type { Clock } from '@parikshahub/clock';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { newUuidV7 } from '@parikshahub/ids';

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

/**
 * Pure deterministic D-19 fold rule: compare by (eventTimeMs, centreSeq); on exact tie PRESENT wins.
 */
function shouldReplace(current: FoldedAttendance | undefined, incoming: FoldedAttendance): boolean {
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
  private readonly currentByKey = new Map<string, FoldedAttendance>();
  private readonly withheldSheets = new Map<string, { sheetId: string; centreId: string; shiftId: ShiftId; examCycleId: string }>();
  private readonly closedShifts = new Map<string, { presentCount: number; absentCount: number; closedAt: string }>();
  private readonly outbox: EventEnvelope[] = [];

  constructor(private readonly options: { clock: Clock }) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getOutbox(): readonly EventEnvelope[] {
    return this.outbox;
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

      const candidate: FoldedAttendance = {
        ...ev,
        eventTimeMs: Date.parse(ev.eventTime)
      };
      const k = this.key(ev.examCycleId, ev.centreId, ev.shiftId, ev.applicantId);
      const existing = this.currentByKey.get(k);
      if (shouldReplace(existing, candidate)) {
        this.currentByKey.set(k, candidate);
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

        // If a sheet was previously withheld for this absent applicant and late PRESENT arrives, release it!
        if (ev.status === 'PRESENT') {
          this.withheldSheets.delete(`${ev.examCycleId}:${ev.applicantId}`);
        }
      }
    }
    return changed;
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

  closeCentreShift(
    examCycleId: string,
    centreId: string,
    shiftId: ShiftId,
    correlationId: string
  ): { presentCount: number; absentCount: number; closedAt: string } {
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
    const closure = { presentCount, absentCount, closedAt };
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

  isCentreShiftClosed(examCycleId: string, centreId: string, shiftId: ShiftId): boolean {
    return this.closedShifts.has(`${examCycleId}:${centreId}:${shiftId}`);
  }
}
