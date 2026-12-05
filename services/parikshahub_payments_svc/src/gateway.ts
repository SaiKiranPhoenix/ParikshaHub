import { constantTimeEqual, hmacSha256Hex } from '@parikshahub/crypto';

export interface GatewayOrderResult {
  gatewayOrderId: string;
  gatewayTxnId: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
}

export interface GatewayStatusResult {
  merchantOrderId: string;
  gatewayTxnId: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  amountPaise: number;
}

export interface GatewayRefundResult {
  gatewayRefundId: string;
  status: 'REFUNDED';
}

export interface PaymentGatewayAdapter {
  createOrder(params: { merchantOrderId: string; amountPaise: number }): Promise<GatewayOrderResult>;
  queryStatus(merchantOrderId: string): Promise<GatewayStatusResult>;
  refund(params: {
    refundReference: string;
    gatewayTxnId: string;
    amountPaise: number;
  }): Promise<GatewayRefundResult>;
  verifyCallbackSignature(rawBody: string, signatureHex: string): boolean;
}

export class HttpPaymentGatewayAdapter implements PaymentGatewayAdapter {
  constructor(
    private readonly baseUrl: string,
    private readonly webhookSecret: string,
    private readonly timeoutMs = 2_000,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  async createOrder(params: {
    merchantOrderId: string;
    amountPaise: number;
  }): Promise<GatewayOrderResult> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, '')}/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!res.ok) {
      throw new Error(`Gateway createOrder failed with status ${String(res.status)}`);
    }
    return (await res.json()) as GatewayOrderResult;
  }

  async queryStatus(merchantOrderId: string): Promise<GatewayStatusResult> {
    const res = await this.fetchImpl(
      `${this.baseUrl.replace(/\/$/, '')}/orders/${encodeURIComponent(merchantOrderId)}/status`,
      { signal: AbortSignal.timeout(this.timeoutMs) }
    );
    if (!res.ok) {
      throw new Error(`Gateway queryStatus failed with status ${String(res.status)}`);
    }
    return (await res.json()) as GatewayStatusResult;
  }

  async refund(params: {
    refundReference: string;
    gatewayTxnId: string;
    amountPaise: number;
  }): Promise<GatewayRefundResult> {
    const res = await this.fetchImpl(`${this.baseUrl.replace(/\/$/, '')}/refunds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    if (!res.ok) {
      throw new Error(`Gateway refund failed with status ${String(res.status)}`);
    }
    return (await res.json()) as GatewayRefundResult;
  }

  verifyCallbackSignature(rawBody: string, signatureHex: string): boolean {
    const expected = hmacSha256Hex(this.webhookSecret, rawBody);
    return constantTimeEqual(expected, signatureHex);
  }
}
