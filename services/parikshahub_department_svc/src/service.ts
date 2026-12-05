import type { Clock } from '@parikshahub/clock';
import {
  buildJwks,
  generateEd25519KeyPair,
  sha256Hex,
  signEd25519,
  type Ed25519KeyPair,
  type Jwks
} from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';

export interface SelectionDiffItem {
  applicantId: string;
  rollNo: string;
  postCode: string;
  changeType: 'ADDED' | 'REMOVED' | 'CHANGED';
  rank: number;
}

export interface DepartmentFeedItem {
  deliveryId: string;
  departmentId: string;
  seq: number;
  prevSeq: number;
  revision: number;
  type: 'SELECTION_PUBLISHED' | 'REVISION_PUBLISHED';
  changes: SelectionDiffItem[];
  ackedAt: string | null;
  createdAt: string;
}

export type WebhookSender = (params: {
  departmentId: string;
  webhookUrl: string;
  headers: Record<string, string>;
  rawBody: string;
}) => Promise<void>;

export class DepartmentService {
  private readonly signingKeys: Ed25519KeyPair[];
  private activeKeyIdx = 0;
  private readonly webhookUrls = new Map<string, string>();
  private readonly feedByDept = new Map<string, DepartmentFeedItem[]>();
  private readonly lastSeqByDept = new Map<string, number>();
  private readonly outbox: EventEnvelope[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      webhookSender?: WebhookSender;
    }
  ) {
    this.signingKeys = [generateEd25519KeyPair('dept-k1')];
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getJwks(): Jwks {
    return buildJwks(
      this.signingKeys.map((k) => ({ kid: k.kid, publicKeyPem: k.publicKeyPem }))
    );
  }

  rotateSigningKey(kid: string): void {
    this.signingKeys.push(generateEd25519KeyPair(kid));
    this.activeKeyIdx = this.signingKeys.length - 1;
  }

  registerDepartment(departmentId: string, webhookUrl: string): void {
    this.webhookUrls.set(departmentId, webhookUrl);
    if (!this.feedByDept.has(departmentId)) {
      this.feedByDept.set(departmentId, []);
      this.lastSeqByDept.set(departmentId, 0);
    }
  }

  appendFeedEvent(params: {
    departmentId: string;
    revision: number;
    type: 'SELECTION_PUBLISHED' | 'REVISION_PUBLISHED';
    changes: SelectionDiffItem[];
  }): DepartmentFeedItem {
    const prevSeq = this.lastSeqByDept.get(params.departmentId) ?? 0;
    const seq = prevSeq + 1;
    this.lastSeqByDept.set(params.departmentId, seq);

    const item: DepartmentFeedItem = {
      deliveryId: newUuidV7(this.options.clock.nowMs()),
      departmentId: params.departmentId,
      seq,
      prevSeq,
      revision: params.revision,
      type: params.type,
      changes: params.changes,
      ackedAt: null,
      createdAt: this.options.clock.nowIso()
    };
    const arr = this.feedByDept.get(params.departmentId) ?? [];
    arr.push(item);
    this.feedByDept.set(params.departmentId, arr);
    return item;
  }

  signWebhookItem(item: DepartmentFeedItem): {
    headers: Record<string, string>;
    rawBody: string;
  } {
    const key = this.signingKeys[this.activeKeyIdx];
    if (!key) throw new Error('No active signing key');
    const timestampIso = this.options.clock.nowIso();
    const rawBody = JSON.stringify({
      type: item.type,
      revision: item.revision,
      changes: item.changes,
      prevSeq: item.prevSeq
    });
    const bodyHash = sha256Hex(rawBody);
    const canonical = `${timestampIso}.${String(item.seq)}.${bodyHash}`;
    const signature = signEd25519(canonical, key.privateKeyPem);

    return {
      headers: {
        'x-parikshahub-key-id': key.kid,
        'x-parikshahub-timestamp': timestampIso,
        'x-parikshahub-delivery-id': item.deliveryId,
        'x-parikshahub-seq': String(item.seq),
        'x-parikshahub-signature': signature,
        'content-type': 'application/json'
      },
      rawBody
    };
  }

  async dispatchPendingForDepartment(
    departmentId: string,
    correlationId: string
  ): Promise<{ dispatched: number; failed: boolean }> {
    const sender = this.options.webhookSender;
    if (!sender) return { dispatched: 0, failed: false };
    const webhookUrl = this.webhookUrls.get(departmentId);
    if (!webhookUrl) return { dispatched: 0, failed: false };

    const items = this.feedByDept.get(departmentId) ?? [];
    let dispatched = 0;
    for (const item of items) {
      if (item.ackedAt) continue;
      const signed = this.signWebhookItem(item);
      try {
        await sender({
          departmentId,
          webhookUrl,
          headers: signed.headers,
          rawBody: signed.rawBody
        });
        this.acknowledgeDelivery(departmentId, item.deliveryId, item.seq, correlationId);
        dispatched += 1;
      } catch {
        // Ordered stream per department: stop delivering later seq until current seq succeeds
        return { dispatched, failed: true };
      }
    }
    return { dispatched, failed: false };
  }

  getFeed(departmentId: string, afterSeq = 0, limit = 100): DepartmentFeedItem[] {
    const items = this.feedByDept.get(departmentId) ?? [];
    return items.filter((i) => i.seq > afterSeq).slice(0, limit);
  }

  acknowledgeDelivery(
    departmentId: string,
    deliveryId: string,
    seq: number,
    correlationId: string
  ): DepartmentFeedItem {
    const items = this.feedByDept.get(departmentId) ?? [];
    const item = items.find((i) => i.deliveryId === deliveryId && i.seq === seq);
    if (!item) {
      throw new HttpProblemError({ status: 404, title: 'Delivery Not Found' });
    }
    if (!item.ackedAt) {
      item.ackedAt = this.options.clock.nowIso();
      this.outbox.push(
        buildEventEnvelope({
          type: 'department.delivery.acknowledged.v1',
          producer: 'parikshahub_department_svc',
          aggregateId: departmentId,
          aggregateVersion: item.seq,
          correlationId,
          clock: this.options.clock,
          payload: {
            departmentId,
            deliveryId,
            seq: item.seq,
            revisionId: newUuidV7(this.options.clock.nowMs()),
            acknowledgedAt: item.ackedAt
          }
        })
      );
    }
    return item;
  }

  getOutbox(): readonly EventEnvelope[] {
    return this.outbox;
  }
}
