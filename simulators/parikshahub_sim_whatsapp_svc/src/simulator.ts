import type { Clock } from '@parikshahub/clock';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';

export interface WhatsappSimSwitches {
  down: boolean;
  maxMsgsPerSec: number;
  receiptDelayMs: number;
  costPerMessagePaise: number;
  enforceOptIn: boolean;
}

export interface WhatsappLogEntry {
  vendorRef: string;
  clientRef: string;
  to: string;
  body: string;
  acceptedAtMs: number;
  receiptAvailableAtMs: number;
  costPaise: number;
}

export class WhatsappSimulator {
  private switches: WhatsappSimSwitches = {
    down: false,
    maxMsgsPerSec: 400,
    receiptDelayMs: 180_000, // 3 minutes late receipts per SIM-WA-01
    costPerMessagePaise: 75,
    enforceOptIn: true
  };

  private tokens: number;
  private lastRefillMs: number;
  private readonly optedIn = new Set<string>();
  private readonly sentLog: WhatsappLogEntry[] = [];
  private readonly countByClientRef = new Map<string, number>();
  private totalCostPaise = 0;

  constructor(private readonly options: { clock: Clock }) {
    this.tokens = this.switches.maxMsgsPerSec;
    this.lastRefillMs = options.clock.nowMs();
  }

  getClock(): Clock {
    return this.options.clock;
  }

  setOptIn(to: string, optedIn: boolean): void {
    if (optedIn) {
      this.optedIn.add(to);
    } else {
      this.optedIn.delete(to);
    }
  }

  isOptedIn(to: string): boolean {
    return !this.switches.enforceOptIn || this.optedIn.has(to);
  }

  getSwitches(): WhatsappSimSwitches {
    return { ...this.switches };
  }

  updateSwitches(patch: Partial<WhatsappSimSwitches>): WhatsappSimSwitches {
    this.switches = { ...this.switches, ...patch };
    return this.getSwitches();
  }

  reset(): void {
    this.sentLog.length = 0;
    this.countByClientRef.clear();
    this.optedIn.clear();
    this.totalCostPaise = 0;
    this.switches = {
      down: false,
      maxMsgsPerSec: 400,
      receiptDelayMs: 180_000,
      costPerMessagePaise: 75,
      enforceOptIn: true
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

  sendWhatsapp(params: { clientRef: string; to: string; body: string }): {
    vendorRef: string;
    accepted: true;
    costPaise: number;
  } {
    if (this.switches.down) {
      throw new HttpProblemError({ status: 503, title: 'WhatsApp Vendor Unavailable' });
    }
    if (!this.isOptedIn(params.to)) {
      throw new HttpProblemError({ status: 422, title: 'Recipient Not Opted In' });
    }

    const nowMs = this.options.clock.nowMs();
    this.refillTokens(nowMs);
    if (this.tokens < 1) {
      throw new HttpProblemError({ status: 429, title: 'WhatsApp Rate Limit Exceeded' });
    }
    this.tokens -= 1;

    this.countByClientRef.set(params.clientRef, (this.countByClientRef.get(params.clientRef) ?? 0) + 1);
    const vendorRef = `WA_${newUuidV7(nowMs).slice(0, 8)}`;
    this.totalCostPaise += this.switches.costPerMessagePaise;

    this.sentLog.push({
      vendorRef,
      clientRef: params.clientRef,
      to: params.to,
      body: params.body,
      acceptedAtMs: nowMs,
      receiptAvailableAtMs: nowMs + this.switches.receiptDelayMs,
      costPaise: this.switches.costPerMessagePaise
    });

    return { vendorRef, accepted: true, costPaise: this.switches.costPerMessagePaise };
  }

  pollDueReceiptsOutOfOrder(): Array<{
    vendorRef: string;
    clientRef: string;
    status: 'DELIVERED';
    occurredAt: string;
  }> {
    const nowMs = this.options.clock.nowMs();
    const due = this.sentLog
      .filter((m) => nowMs >= m.receiptAvailableAtMs)
      .map((m) => ({
        vendorRef: m.vendorRef,
        clientRef: m.clientRef,
        status: 'DELIVERED' as const,
        occurredAt: this.options.clock.nowIso()
      }));
    return due.reverse();
  }

  getTotalCostPaise(): number {
    return this.totalCostPaise;
  }

  getClientRefCounts(): Map<string, number> {
    return new Map(this.countByClientRef);
  }

  getSentLog(): readonly WhatsappLogEntry[] {
    return this.sentLog;
  }
}
