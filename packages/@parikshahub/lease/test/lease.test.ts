import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import { InMemoryLeaseManager } from '../src/index.js';

describe('@parikshahub/lease (PKG-22)', () => {
  it('enforces exclusive ownership, supports heartbeat renewal, and allows takeover after VirtualClock expiry', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const manager = new InMemoryLeaseManager(clock);

    const g1 = await manager.tryAcquire('chunk:rescore:1', 'worker-a', 10_000);
    expect(g1?.holderId).toBe('worker-a');

    // worker-b cannot steal active lease
    expect(await manager.tryAcquire('chunk:rescore:1', 'worker-b', 10_000)).toBeNull();

    // Heartbeat extends lease
    clock.advanceBy(6_000);
    const renewed = await manager.renew('chunk:rescore:1', 'worker-a', 10_000);
    expect(renewed?.expiresAtMs).toBe(1_765_000_016_000);

    // Still locked at +5s after renewal
    clock.advanceBy(5_000);
    expect(await manager.tryAcquire('chunk:rescore:1', 'worker-b', 10_000)).toBeNull();

    // Crash worker-a -> lease expires -> worker-b acquires cleanly
    clock.advanceBy(5_000);
    const expired = await manager.sweepExpired();
    expect(expired).toEqual(['chunk:rescore:1']);
    const g2 = await manager.tryAcquire('chunk:rescore:1', 'worker-b', 10_000);
    expect(g2?.holderId).toBe('worker-b');
    expect(await manager.release('chunk:rescore:1', 'worker-a')).toBe(false);
    expect(await manager.release('chunk:rescore:1', 'worker-b')).toBe(true);
  });
});
