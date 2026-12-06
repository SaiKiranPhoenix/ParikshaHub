import type { Clock } from '@parikshahub/clock';
import { hmacSha256Hex } from '@parikshahub/crypto';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';

export interface PaymentSimSwitches {
  timeoutNextNCalls: number;
  refundTimeoutNextN: number;
  statusQueryDisagrees: boolean;
  badSignature: boolean;
  duplicateCallbackCount: number;
  forceOutcome: 'SUCCESS' | 'FAILED' | 'PENDING';
}

export interface SimOrder {
  merchantOrderId: string;
  gatewayOrderId: string;
  gatewayTxnId: string;
  amountPaise: number;
  authoritativeStatus: 'PENDING' | 'SUCCESS' | 'FAILED';
  createdAt: string;
  chargeCount: number;
}

export interface SimRefund {
  refundReference: string;
  gatewayRefundId: string;
  gatewayTxnId: string;
  amountPaise: number;
  status: 'REFUNDED';
  createdAt: string;
}

export class PaymentSimulator {
  private switches: PaymentSimSwitches = {
    timeoutNextNCalls: 0,
    refundTimeoutNextN: 0,
    statusQueryDisagrees: false,
    badSignature: false,
    duplicateCallbackCount: 1,
    forceOutcome: 'SUCCESS'
  };

  private readonly orders = new Map<string, SimOrder>();
  private readonly refunds = new Map<string, SimRefund>();
  private readonly requestLog: Array<{ op: string; ref: string; at: string; timedOut: boolean }> = [];

  constructor(
    private readonly options: {
      clock: Clock;
      webhookSecret: string;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getSwitches(): PaymentSimSwitches {
    return { ...this.switches };
  }

  updateSwitches(patch: Partial<PaymentSimSwitches>): PaymentSimSwitches {
    this.switches = { ...this.switches, ...patch };
    return this.getSwitches();
  }

  reset(): void {
    this.orders.clear();
    this.refunds.clear();
    this.requestLog.length = 0;
    this.switches = {
      timeoutNextNCalls: 0,
      refundTimeoutNextN: 0,
      statusQueryDisagrees: false,
      badSignature: false,
      duplicateCallbackCount: 1,
      forceOutcome: 'SUCCESS'
    };
  }

  createOrder(params: { merchantOrderId: string; amountPaise: number }): SimOrder {
    const nowIso = this.options.clock.nowIso();
    if (this.switches.timeoutNextNCalls > 0) {
      this.switches.timeoutNextNCalls -= 1;
      // Record that the gateway internally processed the order even though response timed out!
      const existing = this.orders.get(params.merchantOrderId);
      if (!existing) {
        this.orders.set(params.merchantOrderId, {
          merchantOrderId: params.merchantOrderId,
          gatewayOrderId: `GW_ORD_${newUuidV7(this.options.clock.nowMs()).slice(0, 8)}`,
          gatewayTxnId: `GW_TXN_${newUuidV7(this.options.clock.nowMs()).slice(0, 8)}`,
          amountPaise: params.amountPaise,
          authoritativeStatus: this.switches.forceOutcome,
          createdAt: nowIso,
          chargeCount: this.switches.forceOutcome === 'SUCCESS' ? 1 : 0
        });
      }
      this.requestLog.push({ op: 'createOrder', ref: params.merchantOrderId, at: nowIso, timedOut: true });
      throw new HttpProblemError({ status: 504, title: 'Simulated Gateway Timeout' });
    }

    const existing = this.orders.get(params.merchantOrderId);
    if (existing) {
      this.requestLog.push({ op: 'createOrder', ref: params.merchantOrderId, at: nowIso, timedOut: false });
      return existing;
    }

    const order: SimOrder = {
      merchantOrderId: params.merchantOrderId,
      gatewayOrderId: `GW_ORD_${newUuidV7(this.options.clock.nowMs()).slice(0, 8)}`,
      gatewayTxnId: `GW_TXN_${newUuidV7(this.options.clock.nowMs()).slice(0, 8)}`,
      amountPaise: params.amountPaise,
      authoritativeStatus: this.switches.forceOutcome,
      createdAt: nowIso,
      chargeCount: this.switches.forceOutcome === 'SUCCESS' ? 1 : 0
    };
    this.orders.set(params.merchantOrderId, order);
    this.requestLog.push({ op: 'createOrder', ref: params.merchantOrderId, at: nowIso, timedOut: false });
    return order;
  }

  queryStatus(merchantOrderId: string): {
    merchantOrderId: string;
    gatewayTxnId: string;
    status: 'PENDING' | 'SUCCESS' | 'FAILED';
    amountPaise: number;
  } {
    const order = this.orders.get(merchantOrderId);
    if (!order) {
      throw new HttpProblemError({ status: 404, title: 'Order Not Found' });
    }
    this.requestLog.push({
      op: 'queryStatus',
      ref: merchantOrderId,
      at: this.options.clock.nowIso(),
      timedOut: false
    });
    return {
      merchantOrderId: order.merchantOrderId,
      gatewayTxnId: order.gatewayTxnId,
      status: order.authoritativeStatus,
      amountPaise: order.amountPaise
    };
  }

  buildCallbackPayload(merchantOrderId: string, overrideStatus?: 'SUCCESS' | 'FAILED') {
    const order = this.orders.get(merchantOrderId);
    if (!order) {
      throw new HttpProblemError({ status: 404, title: 'Order Not Found' });
    }
    const callbackStatus =
      overrideStatus ??
      (this.switches.statusQueryDisagrees
        ? order.authoritativeStatus === 'SUCCESS'
          ? 'FAILED'
          : 'SUCCESS'
        : order.authoritativeStatus === 'PENDING'
          ? 'SUCCESS'
          : order.authoritativeStatus);

    const payload = {
      gatewayEventId: newUuidV7(this.options.clock.nowMs()),
      merchantOrderId: order.merchantOrderId,
      gatewayTxnId: order.gatewayTxnId,
      status: callbackStatus,
      amountPaise: order.amountPaise,
      occurredAt: this.options.clock.nowIso()
    };
    const raw = JSON.stringify(payload);
    const sig = this.switches.badSignature
      ? '0'.repeat(64)
      : hmacSha256Hex(this.options.webhookSecret, raw);
    return { payload, signature: sig };
  }

  refund(params: { refundReference: string; gatewayTxnId: string; amountPaise: number }): SimRefund {
    const nowIso = this.options.clock.nowIso();
    if (this.switches.refundTimeoutNextN > 0) {
      this.switches.refundTimeoutNextN -= 1;
      // Gateway processed it idempotently, client timed out
      if (!this.refunds.has(params.refundReference)) {
        this.refunds.set(params.refundReference, {
          refundReference: params.refundReference,
          gatewayRefundId: `GW_REF_${newUuidV7(this.options.clock.nowMs()).slice(0, 8)}`,
          gatewayTxnId: params.gatewayTxnId,
          amountPaise: params.amountPaise,
          status: 'REFUNDED',
          createdAt: nowIso
        });
      }
      throw new HttpProblemError({ status: 504, title: 'Simulated Refund Timeout' });
    }

    const existing = this.refunds.get(params.refundReference);
    if (existing) return existing;

    const rec: SimRefund = {
      refundReference: params.refundReference,
      gatewayRefundId: `GW_REF_${newUuidV7(this.options.clock.nowMs()).slice(0, 8)}`,
      gatewayTxnId: params.gatewayTxnId,
      amountPaise: params.amountPaise,
      status: 'REFUNDED',
      createdAt: nowIso
    };
    this.refunds.set(params.refundReference, rec);
    return rec;
  }

  queryRefund(refundReference: string): SimRefund {
    const rec = this.refunds.get(refundReference);
    if (!rec) {
      throw new HttpProblemError({ status: 404, title: 'Refund Not Found' });
    }
    this.requestLog.push({
      op: 'queryRefund',
      ref: refundReference,
      at: this.options.clock.nowIso(),
      timedOut: false
    });
    return rec;
  }

  getSettlementReport(datePrefix?: string): {
    generatedAt: string;
    settlements: SimOrder[];
    refunds: SimRefund[];
  } {
    const filterDate = (iso: string) => (!datePrefix ? true : iso.startsWith(datePrefix));
    return {
      generatedAt: this.options.clock.nowIso(),
      settlements: Array.from(this.orders.values()).filter(
        (o) => o.authoritativeStatus === 'SUCCESS' && filterDate(o.createdAt)
      ),
      refunds: Array.from(this.refunds.values()).filter((r) => filterDate(r.createdAt))
    };
  }

  getRequestsSummary() {
    const chargesByOrder: Record<string, number> = {};
    for (const [k, o] of this.orders.entries()) {
      chargesByOrder[k] = o.chargeCount;
    }
    return {
      totalOrders: this.orders.size,
      totalRefunds: this.refunds.size,
      chargesByOrder,
      requestLog: this.requestLog
    };
  }
}
