export interface Clock {
  nowMs(): number;
  nowDate(): Date;
  nowIso(): string;
  sleep(ms: number): Promise<void>;
  sleepUntil(targetMs: number): Promise<void>;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }

  nowDate(): Date {
    return new Date();
  }

  nowIso(): string {
    return new Date().toISOString();
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  async sleepUntil(targetMs: number): Promise<void> {
    const delta = targetMs - this.nowMs();
    if (delta > 0) {
      await this.sleep(delta);
    }
  }
}

interface PendingWaiter {
  targetMs: number;
  resolve: () => void;
}

export class VirtualClock implements Clock {
  private currentMs: number;
  private frozen: boolean;
  private lastRealTickMs: number;
  private waiters: PendingWaiter[] = [];

  constructor(initialMs: number, options?: { frozen?: boolean }) {
    this.currentMs = Math.floor(initialMs);
    this.frozen = options?.frozen ?? true;
    this.lastRealTickMs = Date.now();
  }

  private syncIfUnfrozen(): void {
    if (this.frozen) return;
    const realNow = Date.now();
    const elapsed = realNow - this.lastRealTickMs;
    if (elapsed > 0) {
      this.currentMs += elapsed;
      this.lastRealTickMs = realNow;
      this.flushWaiters();
    }
  }

  private flushWaiters(): void {
    const remaining: PendingWaiter[] = [];
    for (const w of this.waiters) {
      if (this.currentMs >= w.targetMs) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  nowMs(): number {
    this.syncIfUnfrozen();
    return this.currentMs;
  }

  nowDate(): Date {
    return new Date(this.nowMs());
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  set(targetMs: number): void {
    this.currentMs = Math.floor(targetMs);
    this.lastRealTickMs = Date.now();
    this.flushWaiters();
  }

  advanceBy(deltaMs: number): number {
    if (deltaMs < 0) {
      throw new Error(`VirtualClock.advanceBy requires non-negative delta, got ${String(deltaMs)}`);
    }
    this.syncIfUnfrozen();
    this.currentMs += Math.floor(deltaMs);
    this.lastRealTickMs = Date.now();
    this.flushWaiters();
    return this.currentMs;
  }

  freeze(): void {
    this.syncIfUnfrozen();
    this.frozen = true;
  }

  resume(): void {
    this.lastRealTickMs = Date.now();
    this.frozen = false;
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return this.sleepUntil(this.nowMs() + ms);
  }

  sleepUntil(targetMs: number): Promise<void> {
    if (this.nowMs() >= targetMs) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push({ targetMs, resolve });
    });
  }
}

export interface RemoteClockSnapshot {
  nowMs: number;
  frozen: boolean;
  updatedAtRealMs: number;
}

export interface RemoteClockOptions {
  controlUrl: string;
  pollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  onError?: (err: unknown) => void;
}

/**
 * RemoteClock polls control_svc (default every 200ms <= 250ms target) and interpolates
 * between polls when unfrozen, keeping all distributed services within <=250ms of virtual time.
 */
export class RemoteClock implements Clock {
  private readonly controlUrl: string;
  private readonly pollIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onError?: (err: unknown) => void;

  private anchorVirtualMs = Date.now();
  private anchorRealMs = Date.now();
  private frozen = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private waiters: PendingWaiter[] = [];

  constructor(options: RemoteClockOptions) {
    this.controlUrl = options.controlUrl.replace(/\/$/, '');
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onError = options.onError;
  }

  async start(): Promise<void> {
    await this.syncOnce();
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.syncOnce();
      }, this.pollIntervalMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  applySnapshot(snapshot: { nowMs: number; frozen: boolean }): void {
    this.anchorVirtualMs = snapshot.nowMs;
    this.anchorRealMs = Date.now();
    this.frozen = snapshot.frozen;
    this.flushWaiters();
  }

  async syncOnce(): Promise<void> {
    try {
      const res = await this.fetchImpl(`${this.controlUrl}/clock`, {
        signal: AbortSignal.timeout(1000)
      });
      if (!res.ok) return;
      const data = (await res.json()) as { nowMs?: unknown; frozen?: unknown };
      if (typeof data.nowMs === 'number' && typeof data.frozen === 'boolean') {
        this.applySnapshot({ nowMs: data.nowMs, frozen: data.frozen });
      }
    } catch (err) {
      this.onError?.(err);
    }
  }

  private flushWaiters(): void {
    const current = this.nowMs();
    const remaining: PendingWaiter[] = [];
    for (const w of this.waiters) {
      if (current >= w.targetMs) {
        w.resolve();
      } else {
        remaining.push(w);
      }
    }
    this.waiters = remaining;
  }

  nowMs(): number {
    if (this.frozen) {
      return this.anchorVirtualMs;
    }
    const elapsed = Math.max(0, Date.now() - this.anchorRealMs);
    return this.anchorVirtualMs + elapsed;
  }

  nowDate(): Date {
    return new Date(this.nowMs());
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return this.sleepUntil(this.nowMs() + ms);
  }

  sleepUntil(targetMs: number): Promise<void> {
    if (this.nowMs() >= targetMs) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push({ targetMs, resolve });
      // Ensure poll timer is active or fallback timeout wakes waiter
      if (!this.timer) {
        const delay = Math.min(this.pollIntervalMs, Math.max(10, targetMs - this.nowMs()));
        setTimeout(() => {
          this.flushWaiters();
        }, delay).unref();
      }
    });
  }
}
