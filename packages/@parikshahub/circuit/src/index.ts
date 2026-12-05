import type { Clock } from '@parikshahub/clock';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class CircuitOpenError extends Error {
  constructor(
    public readonly circuitName: string,
    public readonly retryAfterMs: number
  ) {
    super(`Circuit breaker "${circuitName}" is OPEN`);
    this.name = 'CircuitOpenError';
  }
}

export class BulkheadFullError extends Error {
  constructor(public readonly bulkheadName: string) {
    super(`Bulkhead "${bulkheadName}" rejected call due to concurrency saturation`);
    this.name = 'BulkheadFullError';
  }
}

export interface CircuitBreakerOptions {
  name: string;
  clock: Clock;
  failureThreshold?: number;
  cooldownMs?: number;
  halfOpenMaxProbes?: number;
}

export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private halfOpenProbesInFlight = 0;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenMaxProbes: number;

  constructor(private readonly opts: CircuitBreakerOptions) {
    this.failureThreshold = opts.failureThreshold ?? 5;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.halfOpenMaxProbes = opts.halfOpenMaxProbes ?? 1;
  }

  getState(): CircuitState {
    if (this.state === 'OPEN') {
      const elapsed = this.opts.clock.nowMs() - this.openedAtMs;
      if (elapsed >= this.cooldownMs) {
        return 'HALF_OPEN';
      }
    }
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const nowMs = this.opts.clock.nowMs();
    if (this.state === 'OPEN') {
      const elapsed = nowMs - this.openedAtMs;
      if (elapsed < this.cooldownMs) {
        throw new CircuitOpenError(this.opts.name, this.cooldownMs - elapsed);
      }
      this.state = 'HALF_OPEN';
      this.halfOpenProbesInFlight = 0;
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenProbesInFlight >= this.halfOpenMaxProbes) {
        throw new CircuitOpenError(this.opts.name, 1000);
      }
      this.halfOpenProbesInFlight += 1;
    }

    try {
      const result = await fn();
      this.consecutiveFailures = 0;
      this.state = 'CLOSED';
      return result;
    } catch (err) {
      this.consecutiveFailures += 1;
      if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
        this.state = 'OPEN';
        this.openedAtMs = this.opts.clock.nowMs();
      }
      throw err;
    } finally {
      if (this.state === 'HALF_OPEN' && this.halfOpenProbesInFlight > 0) {
        this.halfOpenProbesInFlight -= 1;
      }
    }
  }
}

export class Bulkhead {
  private active = 0;

  constructor(
    private readonly name: string,
    private readonly maxConcurrent: number
  ) {}

  getActiveCount(): number {
    return this.active;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      throw new BulkheadFullError(this.name);
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
    }
  }
}

export async function retryWithJitter<T>(
  fn: () => Promise<T>,
  opts: {
    clock: Clock;
    maxAttempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    random?: () => number;
    shouldRetry?: (err: unknown) => boolean;
  }
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 100;
  const maxDelayMs = opts.maxDelayMs ?? 5_000;
  const rng = opts.random ?? (() => 0.5);
  const shouldRetry = opts.shouldRetry ?? (() => true);

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !shouldRetry(err)) {
        throw err;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      const jittered = Math.floor(exp * (0.5 + rng() * 0.5));
      await opts.clock.sleep(jittered);
    }
  }
  throw lastErr;
}
