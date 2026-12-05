import type { Clock } from '@parikshahub/clock';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { newUuidV7 } from '@parikshahub/ids';

export type NotificationChannel = 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PORTAL';
export type DeliveryState = 'PENDING' | 'SENDING' | 'SENT' | 'DELIVERED' | 'FAILED' | 'UNKNOWN';
export type NotificationType =
  | 'SEAT_ASSIGNED'
  | 'ADMIT_CARD_READY'
  | 'CENTRE_CANCELLED'
  | 'OBJECTION_DECIDED'
  | 'RESULT_PUBLISHED'
  | 'REVISION_PUBLISHED';

export interface CandidateContact {
  applicantId: string;
  email: string;
  mobile: string;
  whatsappOptedIn: boolean;
}

export interface NotificationRequest {
  id: string;
  applicantId: string;
  examCycleId: string;
  notificationType: NotificationType;
  subjectRef: string;
  dedupeKey: string;
  messageBody: string;
  status: 'OPEN' | 'COVERED';
  createdAt: string;
}

export interface DeliveryRecord {
  id: string;
  requestId: string;
  applicantId: string;
  channel: NotificationChannel;
  state: DeliveryState;
  clientRef: string;
  vendorRef: string | null;
  ackDeadlineMs: number;
  updatedAt: string;
}

export interface VendorAdapters {
  sendEmail: (params: { clientRef: string; to: string; body: string }) => Promise<{ vendorRef: string }>;
  sendWhatsapp: (params: { clientRef: string; to: string; body: string }) => Promise<{ vendorRef: string }>;
  sendSms: (params: { clientRef: string; to: string; body: string }) => Promise<{ vendorRef: string }>;
  publishPortalInbox: (params: { clientRef: string; applicantId: string; body: string }) => Promise<{ vendorRef: string }>;
}

const STATE_RANK: Record<DeliveryState, number> = {
  PENDING: 1,
  SENDING: 2,
  UNKNOWN: 3,
  SENT: 4,
  FAILED: 4,
  DELIVERED: 5
};

const DEFAULT_WATERFALL: readonly NotificationChannel[] = ['SMS', 'WHATSAPP', 'EMAIL', 'PORTAL'];

export class NotificationService {
  private readonly contacts = new Map<string, CandidateContact>();
  private readonly requestsById = new Map<string, NotificationRequest>();
  private readonly requestIdByDedupe = new Map<string, string>();
  private readonly deliveriesById = new Map<string, DeliveryRecord>();
  private readonly deliveryByRequestChannel = new Map<string, string>();
  private readonly deliveryByClientRef = new Map<string, string>();
  private readonly outbox: EventEnvelope[] = [];
  private readonly ackDeadlineMsByChannel: Record<NotificationChannel, number> = {
    SMS: 60_000,
    WHATSAPP: 300_000,
    EMAIL: 30_000,
    PORTAL: 5_000
  };
  private paused = false;

  constructor(
    private readonly options: {
      clock: Clock;
      vendors: VendorAdapters;
      waterfallOrder?: readonly NotificationChannel[];
    }
  ) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getOutbox(): readonly EventEnvelope[] {
    return this.outbox;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  upsertContact(contact: CandidateContact): void {
    this.contacts.set(contact.applicantId, { ...contact });
  }

  /**
   * Idempotent campaign / event planner (NTF-02, NTF-10): deduped by dedupeKey.
   */
  planNotification(params: {
    applicantId: string;
    examCycleId: string;
    notificationType: NotificationType;
    subjectRef: string;
    messageBody: string;
  }): NotificationRequest {
    const dedupeKey = `${params.applicantId}:${params.notificationType}:${params.subjectRef}`;
    const existingId = this.requestIdByDedupe.get(dedupeKey);
    if (existingId) {
      const existing = this.requestsById.get(existingId);
      if (existing) return existing;
    }

    const id = newUuidV7(this.options.clock.nowMs());
    const req: NotificationRequest = {
      id,
      applicantId: params.applicantId,
      examCycleId: params.examCycleId,
      notificationType: params.notificationType,
      subjectRef: params.subjectRef,
      dedupeKey,
      messageBody: params.messageBody,
      status: 'OPEN',
      createdAt: this.options.clock.nowIso()
    };
    this.requestsById.set(id, req);
    this.requestIdByDedupe.set(dedupeKey, id);

    // Enqueue first eligible channel in waterfall
    const firstChannel = this.pickNextChannel(req, []);
    if (firstChannel) {
      this.createDeliveryIfAbsent(req, firstChannel);
    }
    return req;
  }

  private pickNextChannel(
    req: NotificationRequest,
    triedChannels: readonly NotificationChannel[]
  ): NotificationChannel | null {
    const contact = this.contacts.get(req.applicantId);
    const order = this.options.waterfallOrder ?? DEFAULT_WATERFALL;
    for (const ch of order) {
      if (triedChannels.includes(ch)) continue;
      if (ch === 'WHATSAPP' && contact && !contact.whatsappOptedIn) continue;
      return ch;
    }
    return null;
  }

  private createDeliveryIfAbsent(req: NotificationRequest, channel: NotificationChannel): DeliveryRecord {
    const compositeKey = `${req.id}:${channel}`;
    const existingId = this.deliveryByRequestChannel.get(compositeKey);
    if (existingId) {
      const existing = this.deliveriesById.get(existingId);
      if (existing) return existing;
    }

    const nowMs = this.options.clock.nowMs();
    const id = newUuidV7(nowMs);
    const rec: DeliveryRecord = {
      id,
      requestId: req.id,
      applicantId: req.applicantId,
      channel,
      state: 'PENDING',
      clientRef: id,
      vendorRef: null,
      ackDeadlineMs: nowMs + this.ackDeadlineMsByChannel[channel],
      updatedAt: this.options.clock.nowIso()
    };
    this.deliveriesById.set(id, rec);
    this.deliveryByRequestChannel.set(compositeKey, id);
    this.deliveryByClientRef.set(rec.clientRef, id);
    return rec;
  }

  /**
   * Executes PENDING deliveries with strict D-16 guarantee:
   * commits SENDING BEFORE external vendor call; any crash/timeout marks UNKNOWN
   * and NEVER retries the same channel — instead escalates via sweepUnreached.
   */
  async processPendingDeliveries(correlationId: string, limit = 5000): Promise<number> {
    if (this.paused) return 0;
    let processed = 0;

    for (const del of this.deliveriesById.values()) {
      if (processed >= limit) break;
      if (del.state !== 'PENDING') continue;

      const req = this.requestsById.get(del.requestId);
      const contact = this.contacts.get(del.applicantId);
      if (!req || !contact) continue;

      // Step 1: Persist SENDING state BEFORE calling vendor (D-16)
      del.state = 'SENDING';
      del.updatedAt = this.options.clock.nowIso();

      try {
        let res: { vendorRef: string };
        if (del.channel === 'SMS') {
          res = await this.options.vendors.sendSms({
            clientRef: del.clientRef,
            to: contact.mobile,
            body: req.messageBody
          });
        } else if (del.channel === 'WHATSAPP') {
          res = await this.options.vendors.sendWhatsapp({
            clientRef: del.clientRef,
            to: contact.mobile,
            body: req.messageBody
          });
        } else if (del.channel === 'EMAIL') {
          res = await this.options.vendors.sendEmail({
            clientRef: del.clientRef,
            to: contact.email,
            body: req.messageBody
          });
        } else {
          res = await this.options.vendors.publishPortalInbox({
            clientRef: del.clientRef,
            applicantId: req.applicantId,
            body: req.messageBody
          });
          del.vendorRef = res.vendorRef;
          del.state = 'DELIVERED';
          req.status = 'COVERED';
          del.updatedAt = this.options.clock.nowIso();
          this.emitDeliveryEvent(del, correlationId);
          processed += 1;
          continue;
        }

        del.vendorRef = res.vendorRef;
        del.state = 'SENT';
        del.ackDeadlineMs = this.options.clock.nowMs() + this.ackDeadlineMsByChannel[del.channel];
        del.updatedAt = this.options.clock.nowIso();
        this.emitDeliveryEvent(del, correlationId);
      } catch {
        // Crash/timeout after SENDING -> UNKNOWN (never retry same channel; escalate on sweep)
        del.state = 'UNKNOWN';
        del.ackDeadlineMs = this.options.clock.nowMs();
        del.updatedAt = this.options.clock.nowIso();
        this.emitDeliveryEvent(del, correlationId);
      }

      processed += 1;
    }

    return processed;
  }

  /**
   * Monotonic delivery receipt handler tolerating duplicates, late arrivals, and out-of-order receipts (NTF-06).
   */
  applyReceipt(clientRef: string, state: 'DELIVERED' | 'FAILED', vendorRef: string | undefined, correlationId: string): boolean {
    const delId = this.deliveryByClientRef.get(clientRef);
    if (!delId) return false;
    const del = this.deliveriesById.get(delId);
    if (!del) return false;

    if (STATE_RANK[state] <= STATE_RANK[del.state]) {
      return false;
    }
    del.state = state;
    if (vendorRef) del.vendorRef = vendorRef;
    del.updatedAt = this.options.clock.nowIso();

    if (state === 'DELIVERED') {
      const req = this.requestsById.get(del.requestId);
      if (req) req.status = 'COVERED';
    }

    this.emitDeliveryEvent(del, correlationId);
    return true;
  }

  /**
   * Finds requests whose active deliveries stalled (SENT past deadline, FAILED, UNKNOWN) and escalates next channel (NTF-07).
   */
  sweepUnreached(): number {
    const nowMs = this.options.clock.nowMs();
    let escalated = 0;

    for (const req of this.requestsById.values()) {
      if (req.status === 'COVERED') continue;
      const reqDeliveries = this.getDeliveriesForRequest(req.id);
      if (reqDeliveries.some((d) => d.state === 'DELIVERED' || d.state === 'PENDING')) {
        continue;
      }

      const timedOutOrFailed = reqDeliveries.some(
        (d) =>
          d.state === 'FAILED' ||
          d.state === 'UNKNOWN' ||
          (d.state === 'SENT' && nowMs >= d.ackDeadlineMs)
      );
      if (!timedOutOrFailed) continue;

      const tried = reqDeliveries.map((d) => d.channel);
      const nextCh = this.pickNextChannel(req, tried);
      if (nextCh) {
        this.createDeliveryIfAbsent(req, nextCh);
        escalated += 1;
      }
    }
    return escalated;
  }

  getDeliveriesForRequest(requestId: string): DeliveryRecord[] {
    const list: DeliveryRecord[] = [];
    for (const del of this.deliveriesById.values()) {
      if (del.requestId === requestId) list.push(del);
    }
    return list;
  }

  getCampaignStats(): {
    totalRequests: number;
    covered: number;
    byChannelState: Record<string, number>;
  } {
    const byChannelState: Record<string, number> = {};
    for (const del of this.deliveriesById.values()) {
      const k = `${del.channel}:${del.state}`;
      byChannelState[k] = (byChannelState[k] ?? 0) + 1;
    }
    let covered = 0;
    for (const req of this.requestsById.values()) {
      if (req.status === 'COVERED') covered += 1;
    }
    return {
      totalRequests: this.requestsById.size,
      covered,
      byChannelState
    };
  }

  checkInvariants(): {
    ok: boolean;
    checks: Array<{ name: string; ok: boolean; detail?: string }>;
  } {
    const seenReqChannel = new Set<string>();
    let duplicateChannelDetected = false;
    for (const del of this.deliveriesById.values()) {
      const key = `${del.requestId}:${del.channel}`;
      if (seenReqChannel.has(key)) duplicateChannelDetected = true;
      seenReqChannel.add(key);
    }

    let uncoveredCount = 0;
    for (const req of this.requestsById.values()) {
      if (req.status !== 'COVERED') uncoveredCount += 1;
    }

    return {
      ok: !duplicateChannelDetected && uncoveredCount === 0,
      checks: [
        { name: 'at_most_once_per_channel', ok: !duplicateChannelDetected },
        {
          name: 'full_campaign_coverage',
          ok: uncoveredCount === 0,
          detail: uncoveredCount > 0 ? `${String(uncoveredCount)} uncovered` : undefined
        }
      ]
    };
  }

  private emitDeliveryEvent(del: DeliveryRecord, correlationId: string): void {
    this.outbox.push(
      buildEventEnvelope({
        type: 'notification.delivery.state-changed.v1',
        producer: 'parikshahub_notification_svc',
        aggregateId: del.requestId,
        aggregateVersion: this.outbox.length + 1,
        correlationId,
        clock: this.options.clock,
        payload: {
          deliveryId: del.id,
          requestId: del.requestId,
          applicantId: del.applicantId,
          channel: del.channel,
          state: del.state,
          occurredAt: del.updatedAt
        }
      })
    );
  }
}
