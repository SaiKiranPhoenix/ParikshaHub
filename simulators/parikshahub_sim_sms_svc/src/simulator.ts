import type { Clock } from '@parikshahub/clock';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { createSeededRng, type SeededRng } from '@parikshahub/testkit';

export interface SmsSimSwitches {
  down: boolean;
  maxMsgsPerSec: number;
  silentDropPct: number;
  receiptDelayMs: number;
  receiptDuplicateCount: number;
}

export interface SmsMessageLogEntry {
  vendorRef: string;
  clientRef: string;
  to: string;
  body: string;
  acceptedAtMs: number;
  silentlyDropped: boolean;
  receiptAvailableAtMs: number;
}

export class SmsSimulator {
  private switches: SmsSimSwitches = {
    down: false,
    maxMsgsPerSec: 100,
    silentDropPct: 2,
    receiptDelayMs: 5_000,
    receiptDuplicateCount: 1
  };

  private rng: SeededRng;
  private tokens: number;
  private lastRefillMs: number;
  private readonly sentLog: SmsMessageLogEntry[] = [];
  private readonly countByClientRef = new Map<string, number>();

  constructor(private readonly options: { clock: Clock; seed?: number }) {
    this.rng = createSeededRng(options.seed ?? 42);
    this.tokens = this.switches.maxMsgsPerSec;
    this.lastRefillMs = options.clock.nowMs();
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getSwitches(): SmsSimSwitches {
    return { ...this.switches };
  }

  updateSwitches(patch: Partial<SmsSimSwitches>): SmsSimSwitches {
    this.switches = { ...this.switches, ...patch };
    if (patch.maxMsgsPerSec !== undefined) {
      this.tokens = Math.min(this.tokens, this.switches.maxMsgsPerSec);
    }
    return this.getSwitches();
  }

  reset(seed = 42): void {
    this.sentLog.length = 0;
    this.countByClientRef.clear();
    this.rng = createSeededRng(seed);
    this.switches = {
      down: false,
      maxMsgsPerSec: 100,
      silentDropPct: 2,
      receiptDelayMs: 5_000,
      receiptDuplicateCount: 1
    };
    this.tokens = this.switches.maxMsgsPerSec;
    this.lastRefillMs = this.options.clock.nowMs();
  }

  private refillTokens(nowMs: number): void {
    const elapsedSec = Math.max(0, (nowMs - this.lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      this.tokens = Math.min(
        this.switches.maxMsgsPerSec,
        this.tokens + elapsedSec * this.switches.maxMsgsPerSec
      );
      this.lastRefillMs = nowMs;
    }
  }

  sendSms(params: { clientRef: string; to: string; body: string }): {
    vendorRef: string;
    accepted: true;
  } {
    if (this.switches.down) {
      throw new HttpProblemError({ status: 503, title: 'SMS Vendor Unavailable' });
    }

    const nowMs = this.options.clock.nowMs();
    this.refillTokens(nowMs);
    if (this.tokens < 1) {
      throw new HttpProblemError({
        status: 429,
        title: 'Rate Limit Exceeded',
        detail: `Exceeded ${String(this.switches.maxMsgsPerSec)} msgs/s`
      });
    }
    this.tokens -= 1;

    const count = (this.countByClientRef.get(params.clientRef) ?? 0) + 1;
    this.countByClientRef.set(params.clientRef, count);

    const dropped = this.rng.next() * 100 < this.switches.silentDropPct;
    const vendorRef = `SMS_${newUuidV7(nowMs).slice(0, 8)}`;

    this.sentLog.push({
      vendorRef,
      clientRef: params.clientRef,
      to: params.to,
      body: params.body,
      acceptedAtMs: nowMs,
      silentlyDropped: dropped,
      receiptAvailableAtMs: nowMs + this.switches.receiptDelayMs
    });

    return { vendorRef, accepted: true };
  }

  pollDueReceipts(): Array<{
    vendorRef: string;
    clientRef: string;
    status: 'DELIVERED';
    occurredAt: string;
  }> {
    const nowMs = this.options.clock.nowMs();
    const out: Array<{
      vendorRef: string;
      clientRef: string;
      status: 'DELIVERED';
      occurredAt: string;
    }> = [];
    for (const msg of this.sentLog) {
      if (!msg.silentlyDropped && nowMs >= msg.receiptAvailableAtMs) {
        for (let i = 0; i < this.switches.receiptDuplicateCount; i += 1) {
          out.push({
            vendorRef: msg.vendorRef,
            clientRef: msg.clientRef,
            status: 'DELIVERED',
            occurredAt: this.options.clock.nowIso()
          });
        }
      }
    }
    return out;
  }

  getClientRefCounts(): Map<string, number> {
    return new Map(this.countByClientRef);
  }

  getSentLog(): readonly SmsMessageLogEntry[] {
    return this.sentLog;
  }
}
