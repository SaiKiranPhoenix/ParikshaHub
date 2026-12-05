import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import {
  Bulkhead,
  BulkheadFullError,
  CircuitBreaker,
  CircuitOpenError,
  retryWithJitter
} from '../src/index.js';

describe('@parikshahub/circuit (PKG-20)', () => {
  it('opens circuit on consecutive failures and recovers cleanly after VirtualClock cooldown', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const cb = new CircuitBreaker({ name: 'gw-test', clock, failureThreshold: 2, cooldownMs: 10_000 });

    await expect(cb.execute(() => Promise.reject(new Error('boom-1')))).rejects.toThrow('boom-1');
    await expect(cb.execute(() => Promise.reject(new Error('boom-2')))).rejects.toThrow('boom-2');
    expect(cb.getState()).toBe('OPEN');

    await expect(cb.execute(() => Promise.resolve('blocked'))).rejects.toBeInstanceOf(CircuitOpenError);

    clock.advanceBy(10_000);
    expect(cb.getState()).toBe('HALF_OPEN');
    await expect(cb.execute(() => Promise.resolve('recovered'))).resolves.toBe('recovered');
    expect(cb.getState()).toBe('CLOSED');
  });

  it('enforces Bulkhead concurrency limit and retries with VirtualClock jitter', async () => {
    const bulkhead = new Bulkhead('upstream-bh', 1);
    let releaseFirst!: () => void;
    const p1 = bulkhead.execute(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = () => {
            resolve('first');
          };
        })
    );
    await expect(bulkhead.execute(() => Promise.resolve('second'))).rejects.toBeInstanceOf(
      BulkheadFullError
    );
    releaseFirst();
    expect(await p1).toBe('first');

    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    let attempts = 0;
    const promise = retryWithJitter(
      () => {
        attempts += 1;
        if (attempts < 3) return Promise.reject(new Error('transient'));
        return Promise.resolve('ok');
      },
      { clock, maxAttempts: 3, baseDelayMs: 100 }
    );
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
      clock.advanceBy(100);
    }
    expect(await promise).toBe('ok');
    expect(attempts).toBe(3);
  });
});
