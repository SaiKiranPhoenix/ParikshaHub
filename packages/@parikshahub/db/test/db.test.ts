import { describe, it, expect } from 'vitest';
import {
  OptimisticConcurrencyError,
  chunkArray,
  chunkedInsert,
  hashLockKey,
  outboxEventsTable,
  processedEventsTable
} from '../src/index.js';

describe('@parikshahub/db', () => {
  it('chunks arrays cleanly for bulk inserts', async () => {
    const items = [1, 2, 3, 4, 5, 6, 7];
    expect(chunkArray(items, 3)).toEqual([[1, 2, 3], [4, 5, 6], [7]]);

    const batches: number[][] = [];
    const total = await chunkedInsert(items, 3, async (batch) => {
      batches.push(batch);
    });
    expect(total).toBe(7);
    expect(batches).toHaveLength(3);
  });

  it('produces deterministic signed 32-bit advisory lock keys and defines standard tables', () => {
    const k1 = hashLockKey('allocation:cycle-1');
    const k2 = hashLockKey('allocation:cycle-1');
    const k3 = hashLockKey('allocation:cycle-2');
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(Number.isInteger(k1)).toBe(true);
    expect(outboxEventsTable).toBeDefined();
    expect(processedEventsTable).toBeDefined();
    expect(new OptimisticConcurrencyError('attempt', '1', 2).name).toBe(
      'OptimisticConcurrencyError'
    );
  });
});
