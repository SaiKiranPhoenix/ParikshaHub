import type { Clock } from '@parikshahub/clock';

export interface LeaseGrant {
  resourceKey: string;
  holderId: string;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export interface LeaseManager {
  tryAcquire(resourceKey: string, holderId: string, ttlMs: number): Promise<LeaseGrant | null>;
  renew(resourceKey: string, holderId: string, ttlMs: number): Promise<LeaseGrant | null>;
  release(resourceKey: string, holderId: string): Promise<boolean>;
  sweepExpired(): Promise<string[]>;
}

export class InMemoryLeaseManager implements LeaseManager {
  private readonly leases = new Map<string, LeaseGrant>();

  constructor(private readonly clock: Clock) {}

  tryAcquire(resourceKey: string, holderId: string, ttlMs: number): Promise<LeaseGrant | null> {
    const nowMs = this.clock.nowMs();
    const existing = this.leases.get(resourceKey);
    if (existing && existing.expiresAtMs > nowMs && existing.holderId !== holderId) {
      return Promise.resolve(null);
    }

    const grant: LeaseGrant = {
      resourceKey,
      holderId,
      acquiredAtMs: existing?.holderId === holderId ? existing.acquiredAtMs : nowMs,
      expiresAtMs: nowMs + ttlMs
    };
    this.leases.set(resourceKey, grant);
    return Promise.resolve(grant);
  }

  renew(resourceKey: string, holderId: string, ttlMs: number): Promise<LeaseGrant | null> {
    const nowMs = this.clock.nowMs();
    const existing = this.leases.get(resourceKey);
    if (!existing || existing.holderId !== holderId || existing.expiresAtMs <= nowMs) {
      return Promise.resolve(null);
    }

    const updated: LeaseGrant = {
      ...existing,
      expiresAtMs: nowMs + ttlMs
    };
    this.leases.set(resourceKey, updated);
    return Promise.resolve(updated);
  }

  release(resourceKey: string, holderId: string): Promise<boolean> {
    const existing = this.leases.get(resourceKey);
    if (!existing || existing.holderId !== holderId) {
      return Promise.resolve(false);
    }
    this.leases.delete(resourceKey);
    return Promise.resolve(true);
  }

  sweepExpired(): Promise<string[]> {
    const nowMs = this.clock.nowMs();
    const expired: string[] = [];
    for (const [key, grant] of this.leases.entries()) {
      if (grant.expiresAtMs <= nowMs) {
        this.leases.delete(key);
        expired.push(key);
      }
    }
    return Promise.resolve(expired);
  }
}

export interface RedisLeaseClient {
  set(key: string, value: string, mode: 'PX', ttlMs: number, nx: 'NX'): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export const RENEW_LEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

export const RELEASE_LEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export class RedisLeaseManager implements LeaseManager {
  constructor(
    private readonly redis: RedisLeaseClient,
    private readonly clock: Clock
  ) {}

  async tryAcquire(resourceKey: string, holderId: string, ttlMs: number): Promise<LeaseGrant | null> {
    const ok = await this.redis.set(resourceKey, holderId, 'PX', ttlMs, 'NX');
    if (ok !== 'OK') return null;
    const nowMs = this.clock.nowMs();
    return {
      resourceKey,
      holderId,
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs
    };
  }

  async renew(resourceKey: string, holderId: string, ttlMs: number): Promise<LeaseGrant | null> {
    const res = Number(await this.redis.eval(RENEW_LEASE_LUA, 1, resourceKey, holderId, ttlMs));
    if (res !== 1) return null;
    const nowMs = this.clock.nowMs();
    return {
      resourceKey,
      holderId,
      acquiredAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs
    };
  }

  async release(resourceKey: string, holderId: string): Promise<boolean> {
    const res = Number(await this.redis.eval(RELEASE_LEASE_LUA, 1, resourceKey, holderId));
    return res === 1;
  }

  sweepExpired(): Promise<string[]> {
    // Redis handles TTL expiration natively via PX
    return Promise.resolve([]);
  }
}
