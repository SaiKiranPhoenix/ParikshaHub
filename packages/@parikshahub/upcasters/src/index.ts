import { extractEventVersion, type EventEnvelope } from '@parikshahub/events';

export type PayloadUpcaster = (payload: Record<string, unknown>) => Record<string, unknown>;

interface RegisteredUpcaster {
  fromType: string;
  toType: string;
  transform: PayloadUpcaster;
}

/**
 * Registry that upgrades historical event shapes along an explicit version chain on consume (PKG-19, XC-03).
 */
export class UpcasterRegistry {
  private readonly steps = new Map<string, RegisteredUpcaster>();

  register(fromType: string, toType: string, transform: PayloadUpcaster): this {
    this.steps.set(fromType, { fromType, toType, transform });
    return this;
  }

  upcast(envelope: EventEnvelope, maxHops = 16): EventEnvelope {
    let current: EventEnvelope = {
      ...envelope,
      payload: { ...envelope.payload }
    };

    const visited = new Set<string>();
    for (let hop = 0; hop < maxHops; hop += 1) {
      const rule = this.steps.get(current.type);
      if (!rule) {
        return current;
      }
      if (visited.has(rule.fromType)) {
        throw new Error(`Circular upcaster chain detected at ${rule.fromType}`);
      }
      visited.add(rule.fromType);

      const nextPayload = rule.transform(current.payload);
      current = {
        ...current,
        type: rule.toType,
        version: extractEventVersion(rule.toType),
        payload: nextPayload
      };
    }

    throw new Error(`Upcaster exceeded maxHops (${String(maxHops)}) starting at ${envelope.type}`);
  }
}

export function createDefaultUpcasterRegistry(): UpcasterRegistry {
  const registry = new UpcasterRegistry();

  // SC-17 / XC-02: upgrade allocation.seat.assigned.v1 -> allocation.seat.assigned.v2
  registry.register(
    'allocation.seat.assigned.v1',
    'allocation.seat.assigned.v2',
    (payload) => ({
      ...payload,
      seat: {
        centreCode: typeof payload.centreCode === 'string' ? payload.centreCode : '',
        shiftId: typeof payload.shiftId === 'string' ? payload.shiftId : 'SHIFT_1',
        seatNo: typeof payload.seatNo === 'string' ? payload.seatNo : '',
        seatClass: typeof payload.seatClass === 'string' ? payload.seatClass : 'STANDARD'
      }
    })
  );

  return registry;
}
