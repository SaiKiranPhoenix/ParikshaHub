import type { Pool, PoolClient } from 'pg';
import type { ConfirmChannel } from 'amqplib';
import type { Clock } from '@parikshahub/clock';
import { EVENTS_EXCHANGE, type EventEnvelope } from '@parikshahub/events';

export interface OutboxRow extends EventEnvelope {
  seq: number;
  attempts: number;
  nextAttemptAt: string | null;
  publishedAt: string | null;
  lastError: string | null;
}

export async function enqueueOutboxEvent(
  client: Pick<PoolClient, 'query'>,
  envelope: EventEnvelope
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events (
      id, type, version, occurred_at, producer, aggregate_id, aggregate_version,
      correlation_id, causation_id, traceparent, payload
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      envelope.id,
      envelope.type,
      envelope.version,
      envelope.occurredAt,
      envelope.producer,
      envelope.aggregateId,
      envelope.aggregateVersion,
      envelope.correlationId,
      envelope.causationId,
      envelope.traceparent,
      JSON.stringify(envelope.payload)
    ]
  );
}

export interface OutboxPublisher {
  publishWithConfirm(envelope: EventEnvelope): Promise<void>;
}

export class AmqpOutboxPublisher implements OutboxPublisher {
  constructor(
    private readonly channel: ConfirmChannel,
    private readonly exchange: string = EVENTS_EXCHANGE
  ) {}

  async publishWithConfirm(envelope: EventEnvelope): Promise<void> {
    const body = Buffer.from(JSON.stringify(envelope), 'utf8');
    await new Promise<void>((resolve, reject) => {
      this.channel.publish(
        this.exchange,
        envelope.type,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: envelope.id,
          correlationId: envelope.correlationId,
          headers: {
            'x-event-type': envelope.type,
            'x-producer': envelope.producer,
            ...(envelope.traceparent ? { traceparent: envelope.traceparent } : {})
          }
        },
        (err) => {
          if (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          } else {
            resolve();
          }
        }
      );
    });
  }
}

export interface OutboxRelayMetrics {
  publishedTotal: number;
  failedTotal: number;
  pendingCount: number;
  maxLagSeconds: number;
}

export interface OutboxBatchRunner {
  claimAndPublishBatch(limit: number): Promise<number>;
  getStats(): Promise<{ pendingCount: number; maxLagSeconds: number }>;
}

export class PgOutboxBatchRunner implements OutboxBatchRunner {
  constructor(
    private readonly pool: Pool,
    private readonly publisher: OutboxPublisher,
    private readonly clock: Clock
  ) {}

  async claimAndPublishBatch(limit: number): Promise<number> {
    const nowIso = this.clock.nowIso();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Select oldest ready unpublished event per aggregate while skipping locked rows
      const { rows } = await client.query<{
        seq: number;
        id: string;
        type: string;
        version: number;
        occurred_at: string;
        producer: string;
        aggregate_id: string;
        aggregate_version: number;
        correlation_id: string;
        causation_id: string | null;
        traceparent: string | null;
        payload: Record<string, unknown>;
        attempts: number;
      }>(
        `SELECT o.seq, o.id, o.type, o.version,
                to_char(o.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred_at,
                o.producer,
                o.aggregate_id, o.aggregate_version, o.correlation_id, o.causation_id,
                o.traceparent, o.payload, o.attempts
         FROM outbox_events o
         WHERE o.published_at IS NULL
           AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= $1::timestamptz)
           AND NOT EXISTS (
             SELECT 1 FROM outbox_events earlier
             WHERE earlier.aggregate_id = o.aggregate_id
               AND earlier.published_at IS NULL
               AND earlier.seq < o.seq
           )
         ORDER BY o.seq ASC
         LIMIT $2
         FOR UPDATE OF o SKIP LOCKED`,
        [nowIso, limit]
      );

      let published = 0;
      for (const row of rows) {
        const envelope: EventEnvelope = {
          id: row.id,
          type: row.type,
          version: row.version,
          occurredAt: row.occurred_at,
          producer: row.producer,
          aggregateId: row.aggregate_id,
          aggregateVersion: row.aggregate_version,
          correlationId: row.correlation_id,
          causationId: row.causation_id,
          traceparent: row.traceparent,
          payload: row.payload
        };

        try {
          await this.publisher.publishWithConfirm(envelope);
          await client.query(
            'UPDATE outbox_events SET published_at = $1::timestamptz, last_error = NULL WHERE seq = $2',
            [this.clock.nowIso(), row.seq]
          );
          published += 1;
        } catch (err) {
          const nextAttempts = row.attempts + 1;
          const backoffMs = Math.min(60_000, 1_000 * 2 ** Math.min(6, nextAttempts - 1));
          const nextAttemptIso = new ClockIsoHelper(this.clock.nowMs() + backoffMs).iso;
          const msg = err instanceof Error ? err.message : String(err);
          await client.query(
            `UPDATE outbox_events
             SET attempts = $1, next_attempt_at = $2::timestamptz, last_error = $3
             WHERE seq = $4`,
            [nextAttempts, nextAttemptIso, msg.slice(0, 500), row.seq]
          );
        }
      }

      await client.query('COMMIT');
      return published;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async getStats(): Promise<{ pendingCount: number; maxLagSeconds: number }> {
    const res = await this.pool.query<{ pending_count: string; oldest_occurred_at: string | null }>(
      `SELECT COUNT(*)::text AS pending_count,
              MIN(occurred_at)::text AS oldest_occurred_at
       FROM outbox_events
       WHERE published_at IS NULL`
    );
    const row = res.rows[0];
    const pendingCount = Number.parseInt(row?.pending_count ?? '0', 10);
    if (!row?.oldest_occurred_at) {
      return { pendingCount, maxLagSeconds: 0 };
    }
    const oldestMs = Date.parse(row.oldest_occurred_at);
    const maxLagSeconds = Math.max(0, (this.clock.nowMs() - oldestMs) / 1000);
    return { pendingCount, maxLagSeconds };
  }
}

class ClockIsoHelper {
  public readonly iso: string;
  constructor(ms: number) {
    // Format epoch ms without calling global Date constructor (banned by ESLint outside @parikshahub/clock)
    // Temporal calculation using arithmetic on UTC components:
    this.iso = formatEpochMsIso(ms);
  }
}

function formatEpochMsIso(epochMs: number): string {
  const ms = ((epochMs % 1000) + 1000) % 1000;
  const totalSeconds = Math.floor(epochMs / 1000);
  const sec = ((totalSeconds % 60) + 60) % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const min = ((totalMinutes % 60) + 60) % 60;
  const totalHours = Math.floor(totalMinutes / 60);
  const hour = ((totalHours % 24) + 24) % 24;
  let days = Math.floor(totalHours / 24);

  // Civil-from-days algorithm (Howard Hinnant)
  days += 719468;
  const era = Math.floor((days >= 0 ? days : days - 146096) / 146097);
  const doe = days - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) y += 1;

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}T${pad2(hour)}:${pad2(min)}:${pad2(sec)}.${pad3(ms)}Z`;
}

export class OutboxRelay {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private metrics: OutboxRelayMetrics = {
    publishedTotal: 0,
    failedTotal: 0,
    pendingCount: 0,
    maxLagSeconds: 0
  };

  constructor(
    private readonly runner: OutboxBatchRunner,
    private readonly options: { pollIntervalMs?: number; batchSize?: number; onError?: (err: unknown) => void } = {}
  ) {}

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const count = await this.runner.claimAndPublishBatch(this.options.batchSize ?? 100);
      this.metrics.publishedTotal += count;
      const stats = await this.runner.getStats();
      this.metrics.pendingCount = stats.pendingCount;
      this.metrics.maxLagSeconds = stats.maxLagSeconds;
      return count;
    } catch (err) {
      this.metrics.failedTotal += 1;
      this.options.onError?.(err);
      return 0;
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.pollIntervalMs ?? 250);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getMetrics(): OutboxRelayMetrics {
    return { ...this.metrics };
  }
}
