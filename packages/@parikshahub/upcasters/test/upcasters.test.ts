import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { AllocationSeatAssignedV2 } from '@parikshahub/contracts';
import { buildEventEnvelope } from '@parikshahub/events';
import { createDefaultUpcasterRegistry } from '../src/index.js';

describe('@parikshahub/upcasters (PKG-19, SC-17)', () => {
  it('upgrades allocation.seat.assigned.v1 seamlessly to v2 shape matching AllocationSeatAssignedV2', () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const registry = createDefaultUpcasterRegistry();

    const v1 = buildEventEnvelope({
      type: 'allocation.seat.assigned.v1',
      producer: 'parikshahub_allocation_svc',
      aggregateId: '01950000-0000-7000-8000-00000000a001',
      aggregateVersion: 1,
      correlationId: 'c-upcast',
      clock,
      payload: {
        runId: '01950000-0000-7000-8000-000000000010',
        examCycleId: '01950000-0000-7000-8000-000000000001',
        applicantId: '01950000-0000-7000-8000-00000000a001',
        applicationId: '01950000-0000-7000-8000-00000000b001',
        rollNo: 'SSRB2600001',
        centreId: '01950000-0000-7000-8000-00000000c001',
        centreCode: 'CTR-01-01',
        districtCode: 'D-01',
        shiftId: 'SHIFT_1',
        seatId: '01950000-0000-7000-8000-00000000d001',
        seatNo: 'S-12',
        seatClass: 'GROUND_FLOOR',
        overflow: false
      }
    });

    const upgraded = registry.upcast(v1);
    expect(upgraded.type).toBe('allocation.seat.assigned.v2');
    expect(upgraded.version).toBe(2);
    expect(() => AllocationSeatAssignedV2.parse(upgraded.payload)).not.toThrow();
  });
});
