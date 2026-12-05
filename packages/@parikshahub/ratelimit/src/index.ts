import type { Clock } from '@parikshahub/clock';

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimiter {
  consume(key: string, cost?: number): Promise<RateLimitDecision>;
}

export interface RedisEvalClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/**
 * Atomic Redis Lua token-bucket script taking capacity, refillPerSec, nowMs, cost, ttlSec (PKG-21).
 */
export const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillPerSec = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local ttlSec = tonumber(ARGV[5])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local lastMs = tonumber(data[2])

if tokens == nil or lastMs == nil then
  tokens = capacity
  lastMs = nowMs
end

local elapsedSec = math.max(0, (nowMs - lastMs) / 1000.0)
tokens = math.min(capacity, tokens + (elapsedSec * refillPerSec))

local allowed = 0
local retryAfterSec = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  local deficit = cost - tokens
  retryAfterSec = math.ceil(deficit / math.max(0.0001, refillPerSec))
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(nowMs))
redis.call('EXPIRE', key, ttlSec)

return { allowed, math.floor(tokens), retryAfterSec }
`;

export interface TokenBucketConfig {
  clock: Clock;
  capacity: number;
  refillPerSec: number;
  ttlSec?: number;
}

export class RedisTokenBucketLimiter implements RateLimiter {
  private readonly ttlSec: number;

  constructor(
    private readonly redis: RedisEvalClient,
    private readonly config: TokenBucketConfig
  ) {
    this.ttlSec = config.ttlSec ?? Math.ceil((config.capacity / config.refillPerSec) * 2) + 10;
  }

  async consume(key: string, cost = 1): Promise<RateLimitDecision> {
    const res = (await this.redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      key,
      this.config.capacity,
      this.config.refillPerSec,
      this.config.clock.nowMs(),
      cost,
      this.ttlSec
    )) as [number, number, number];

    return {
      allowed: res[0] === 1,
      remaining: res[1],
      retryAfterSec: res[2]
    };
  }
}

interface BucketState {
  tokens: number;
  lastMs: number;
}

export class InMemoryTokenBucketLimiter implements RateLimiter {
  private readonly buckets = new Map<string, BucketState>();

  constructor(private readonly config: TokenBucketConfig) {}

  consume(key: string, cost = 1): Promise<RateLimitDecision> {
    const nowMs = this.config.clock.nowMs();
    const state = this.buckets.get(key) ?? { tokens: this.config.capacity, lastMs: nowMs };
    const elapsedSec = Math.max(0, (nowMs - state.lastMs) / 1000);
    const replenished = Math.min(
      this.config.capacity,
      state.tokens + elapsedSec * this.config.refillPerSec
    );

    if (replenished >= cost) {
      const nextTokens = replenished - cost;
      this.buckets.set(key, { tokens: nextTokens, lastMs: nowMs });
      return Promise.resolve({
        allowed: true,
        remaining: Math.floor(nextTokens),
        retryAfterSec: 0
      });
    }

    this.buckets.set(key, { tokens: replenished, lastMs: nowMs });
    const deficit = cost - replenished;
    return Promise.resolve({
      allowed: false,
      remaining: Math.floor(replenished),
      retryAfterSec: Math.ceil(deficit / Math.max(0.0001, this.config.refillPerSec))
    });
  }
}
