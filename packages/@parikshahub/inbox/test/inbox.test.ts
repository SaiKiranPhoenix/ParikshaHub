import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { consumeIdempotently } from '../src/index.js';

describe('@parikshahub/inbox', () => {
  it('executes handler once and skips duplicate event deliveries', async () => {
    const seen = new Set<string>();
    const clock = new VirtualClock(1_765_000_000_000);
    const mockClient = {
      query: async (_sql: string, values: unknown[] = []) => {
        const key = `${String(values[0])}:${String(values[1])}`;
        if (seen.has(key)) {
          return { rows: [], rowCount: 0 };
        }
        seen.add(key);
        return { rows: [{ event_id: values[0] }], rowCount: 1 };
      }
    };

    let executions = 0;
    const first = await consumeIdempotently(
      mockClient as any,
      { eventId: 'evt-1', consumer: 'allocation', clock },
      async () => {
        executions += 1;
        return 'ok';
      }
    );
    const second = await consumeIdempotently(
      mockClient as any,
      { eventId: 'evt-1', consumer: 'allocation', clock },
      async () => {
        executions += 1;
        return 'ok';
      }
    );

    expect(first).toEqual({ processed: true, duplicate: false, result: 'ok' });
    expect(second).toEqual({ processed: false, duplicate: true });
    expect(executions).toBe(1);
  });
});
