import type { Clock } from '@parikshahub/clock';
import {
  findJwkByKid,
  jwkToPublicKeyPem,
  sha256Hex,
  verifyEd25519,
  type Jwks
} from '@parikshahub/crypto';
import { HttpProblemError } from '@parikshahub/http';

export interface DeptSimSwitches {
  down: boolean;
  return5xx: boolean;
  returnBadAck: boolean;
}

export interface DeptReceivedDelivery {
  departmentId: string;
  deliveryId: string;
  seq: number;
  prevSeq: number;
  signatureValid: boolean;
  seqGapDetected: boolean;
  payload: Record<string, unknown>;
  receivedAt: string;
}

export class DepartmentSimulator {
  private readonly switchesByDept = new Map<string, DeptSimSwitches>();
  private readonly deliveries: DeptReceivedDelivery[] = [];
  private readonly lastSeqByDept = new Map<string, number>();
  private readonly seenDeliveryIds = new Set<string>();

  constructor(
    private readonly options: {
      clock: Clock;
      jwksProvider: () => Promise<Jwks> | Jwks;
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getSwitches(departmentId: string): DeptSimSwitches {
    return (
      this.switchesByDept.get(departmentId) ?? {
        down: false,
        return5xx: false,
        returnBadAck: false
      }
    );
  }

  updateSwitches(departmentId: string, patch: Partial<DeptSimSwitches>): DeptSimSwitches {
    const next = { ...this.getSwitches(departmentId), ...patch };
    this.switchesByDept.set(departmentId, next);
    return next;
  }

  async receiveWebhook(params: {
    departmentId: string;
    keyId: string;
    timestampIso: string;
    deliveryId: string;
    seq: number;
    signature: string;
    rawBody: string;
  }): Promise<{ acked: boolean; duplicate?: boolean; seqGapDetected: boolean }> {
    const sw = this.getSwitches(params.departmentId);
    if (sw.down) {
      throw new HttpProblemError({ status: 503, title: 'Department Endpoint Down' });
    }
    if (sw.return5xx) {
      throw new HttpProblemError({ status: 500, title: 'Department Internal Error' });
    }

    const jwks = await this.options.jwksProvider();
    const jwk = findJwkByKid(jwks, params.keyId);
    if (!jwk) {
      throw new HttpProblemError({ status: 401, title: 'Unknown Key ID' });
    }

    const bodyHash = sha256Hex(params.rawBody);
    const canonical = `${params.timestampIso}.${String(params.seq)}.${bodyHash}`;
    const valid = verifyEd25519(canonical, params.signature, jwkToPublicKeyPem(jwk));
    if (!valid) {
      throw new HttpProblemError({ status: 401, title: 'Invalid Webhook Signature' });
    }

    if (this.seenDeliveryIds.has(params.deliveryId)) {
      return { acked: !sw.returnBadAck, duplicate: true, seqGapDetected: false };
    }

    const parsed = JSON.parse(params.rawBody) as { prevSeq?: number } & Record<string, unknown>;
    const lastSeq = this.lastSeqByDept.get(params.departmentId) ?? 0;
    const seqGapDetected = params.seq !== lastSeq + 1;
    this.lastSeqByDept.set(params.departmentId, Math.max(lastSeq, params.seq));
    this.seenDeliveryIds.add(params.deliveryId);

    this.deliveries.push({
      departmentId: params.departmentId,
      deliveryId: params.deliveryId,
      seq: params.seq,
      prevSeq: parsed.prevSeq ?? lastSeq,
      signatureValid: true,
      seqGapDetected,
      payload: parsed,
      receivedAt: this.options.clock.nowIso()
    });

    if (sw.returnBadAck) {
      throw new HttpProblemError({ status: 400, title: 'Simulated Bad Ack' });
    }
    return { acked: true, seqGapDetected };
  }

  getDeliveries(departmentId?: string): DeptReceivedDelivery[] {
    if (!departmentId) return [...this.deliveries];
    return this.deliveries.filter((d) => d.departmentId === departmentId);
  }
}
