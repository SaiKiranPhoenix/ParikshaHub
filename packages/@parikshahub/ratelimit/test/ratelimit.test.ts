import { describe, it, expect } from 'vitest';
import { VirtualClock } from '@parikshahub/clock';
import {
  InMemoryTokenBucketLimiter,
  RedisTokenBucketLimiter,
  TOKEN_BUCKET_LUA,
  type RedisEvalClient
} from '../src/index.js';

describe('@parikshahub/ratelimit (PKG-21)', () => {
  it('throttles bursts deterministically and refills strictly via VirtualClock', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    const limiter = new InMemoryTokenBucketLimiter({
      clock,
      capacity: 2,
      refillPerSec: 1
    });

    expect((await limiter.consume('ip:1.2.3.4')).allowed).toBe(true);
    expect((await limiter.consume('ip:1.2.3.4')).allowed).toBe(true);
    const blocked = await limiter.consume('ip:1.2.3.4');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(1);

    clock.advanceBy(1_000);
    expect((await limiter.consume('ip:1.2.3.4')).allowed).toBe(true);
  });

  it('passes atomic Lua script + VirtualClock nowMs to Redis eval client', async () => {
    const clock = new VirtualClock(1_765_000_000_000, { frozen: true });
    let capturedScript = '';
    let capturedArgs: Array<string | number> = [];

    const mockRedis: RedisEvalClient = {
      eval(script, _numKeys, ...args) {
        capturedScript = script;
        capturedArgs = args;
        return Promise.resolve([1, 9, 0]);
      }
    };

    const redisLimiter = new RedisTokenBucketLimiter(mockRedis, {
      clock,
      capacity: 10,
      refillPerSec: 10
    });
    const decision = await redisLimiter.consume('sms:vendor', 1);
    expect(decision).toEqual({ allowed: true, remaining: 9, retryAfterSec: 0 });
    expect(capturedScript).toBe(TOKEN_BUCKET_LUA);
    expect(capturedArgs[3]).toBe(1_765_000_000_000);
  });
});
