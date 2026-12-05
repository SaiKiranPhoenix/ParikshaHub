import { describe, it, expect } from 'vitest';
import { VirtualClock, RemoteClock } from '../src/index.js';

describe('@parikshahub/clock', () => {
  it('VirtualClock stays frozen and wakes sleepUntil on advanceBy', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    expect(clock.nowMs()).toBe(1_765_000_000_000);

    let woke = false;
    const waiter = clock.sleep(5_000).then(() => {
      woke = true;
    });

    await Promise.resolve();
    expect(woke).toBe(false);

    clock.advanceBy(4_999);
    await Promise.resolve();
    expect(woke).toBe(false);

    clock.advanceBy(1);
    await waiter;
    expect(woke).toBe(true);
    expect(clock.nowIso()).toBe('2025-12-06T05:46:45.000Z');
  });

  it('RemoteClock syncs snapshot and wakes waiters', async () => {
    let remoteTime = 1_765_000_000_000;
    const rc = new RemoteClock({
      controlUrl: 'http://control.local',
      pollIntervalMs: 50,
      fetchImpl: async () =>
        new Response(JSON.stringify({ nowMs: remoteTime, frozen: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    });

    await rc.syncOnce();
    expect(rc.nowMs()).toBe(1_765_000_000_000);

    let woke = false;
    const p = rc.sleepUntil(1_765_000_010_000).then(() => {
      woke = true;
    });

    remoteTime = 1_765_000_010_000;
    await rc.syncOnce();
    await p;
    expect(woke).toBe(true);
    rc.stop();
  });
});
