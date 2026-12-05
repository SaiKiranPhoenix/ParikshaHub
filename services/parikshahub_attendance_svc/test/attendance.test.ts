import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { AttendanceService } from '../src/service.js';

describe('parikshahub_attendance_svc (ATT-01..05, SC-15)', () => {
  it('converges deterministically on out-of-order/duplicate events, withholds sheet for absent candidate, and releases on late PRESENT correction', () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const cycleId = '01950000-0000-7000-8000-000000000001';
    const centreId = '01950000-0000-7000-8000-00000000c001';
    const appId = '01950000-0000-7000-8000-00000000a001';
    const sheetId = '01950000-0000-7000-8000-00000000e001';

    const att1 = new AttendanceService({ clock });
    const att2 = new AttendanceService({ clock });

    const evA = {
      examCycleId: cycleId,
      centreId,
      shiftId: 'SHIFT_1' as const,
      applicantId: appId,
      status: 'ABSENT' as const,
      eventTime: '2026-12-05T10:05:00+05:30',
      centreSeq: 1
    };
    const evB = {
      examCycleId: cycleId,
      centreId,
      shiftId: 'SHIFT_1' as const,
      applicantId: appId,
      status: 'PRESENT' as const,
      eventTime: '2026-12-05T10:05:00+05:30', // exact tie -> PRESENT wins (D-19)
      centreSeq: 1
    };

    // Order A -> B on att1 vs B -> A -> duplicate B on att2
    att1.ingestSyncBatch([evA], 'c1');
    // Sheet arrives while ABSENT -> withheld!
    const sheetCheck = att1.evaluateScannedSheet(
      { examCycleId: cycleId, sheetId, applicantId: appId, centreId, shiftId: 'SHIFT_1' },
      'c-sheet'
    );
    expect(sheetCheck).toEqual({ allowed: false, reason: 'ABSENT_CANDIDATE' });
    expect(att1.isSheetWithheld(cycleId, appId)).toBe(true);

    // Late PRESENT correction arrives -> releases withheld sheet!
    att1.ingestSyncBatch([evB], 'c2');
    expect(att1.isSheetWithheld(cycleId, appId)).toBe(false);

    att2.ingestSyncBatch([evB, evA, evB], 'c3');
    expect(att1.getStatus(cycleId, centreId, 'SHIFT_1', appId)).toBe('PRESENT');
    expect(att2.getStatus(cycleId, centreId, 'SHIFT_1', appId)).toBe('PRESENT');
  });
});
