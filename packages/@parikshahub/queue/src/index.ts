import type { Channel, ConsumeMessage } from 'amqplib';
import type { Clock } from '@parikshahub/clock';
import {
  DLX_EXCHANGE,
  RETRY_DELAYS_MS,
  RETRY_EXCHANGE,
  dlqName,
  retryQueueName
} from '@parikshahub/events';

export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

export class RetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableError';
  }
}

export type ErrorClassification = 'PERMANENT' | 'RETRYABLE';

export function classifyError(err: unknown): ErrorClassification {
  if (err instanceof PermanentError) return 'PERMANENT';
  if (err instanceof SyntaxError) return 'PERMANENT';
  return 'RETRYABLE';
}

export function computeRetryDelayMs(
  attemptNumber: number,
  baseDelays: readonly number[] = RETRY_DELAYS_MS,
  jitterRatio = 0.2,
  rng: () => number = Math.random
): number {
  const idx = Math.max(0, Math.min(baseDelays.length - 1, attemptNumber - 1));
  const base = baseDelays[idx] ?? 5_000;
  const spread = base * jitterRatio;
  const delta = (rng() * 2 - 1) * spread;
  return Math.max(100, Math.round(base + delta));
}

export interface QueueWorkerMetrics {
  processedTotal: number;
  retriedTotal: number;
  dlqTotal: number;
  inFlight: number;
  paused: boolean;
}

export interface QueueMessageContext {
  attempt: number;
  correlationId: string | undefined;
  routingKey: string;
  headers: Record<string, unknown>;
}

export type QueueMessageHandler = (
  payload: unknown,
  ctx: QueueMessageContext
) => Promise<void>;

export interface WorkerChannelAdapter {
  prefetch(count: number): Promise<unknown>;
  consume(
    queue: string,
    onMessage: (msg: ConsumeMessage | null) => void,
    options?: { noAck?: boolean }
  ): Promise<{ consumerTag: string }>;
  cancel(consumerTag: string): Promise<unknown>;
  ack(msg: ConsumeMessage): void;
  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: Record<string, unknown>
  ): boolean;
}

export interface QueueWorkerOptions {
  queue: string;
  concurrency?: number;
  maxRetries?: number;
  clock: Clock;
  handler: QueueMessageHandler;
  onError?: (err: unknown, ctx: { queue: string; attempt: number }) => void;
}

export class QueueWorker {
  private readonly concurrency: number;
  private readonly maxRetries: number;
  private consumerTag: string | null = null;
  private paused = false;
  private inFlight = 0;
  private drainWaiters: Array<() => void> = [];
  private metrics: Omit<QueueWorkerMetrics, 'inFlight' | 'paused'> = {
    processedTotal: 0,
    retriedTotal: 0,
    dlqTotal: 0
  };

  constructor(
    private readonly channel: WorkerChannelAdapter | Channel,
    private readonly options: QueueWorkerOptions
  ) {
    this.concurrency = options.concurrency ?? 10;
    this.maxRetries = options.maxRetries ?? 3;
  }

  async start(): Promise<void> {
    if (this.consumerTag) return;
    await this.channel.prefetch(this.concurrency);
    const res = await this.channel.consume(
      this.options.queue,
      (msg) => {
        if (!msg) return;
        void this.handleRawMessage(msg);
      },
      { noAck: false }
    );
    this.consumerTag = res.consumerTag;
    this.paused = false;
  }

  async pause(): Promise<void> {
    this.paused = true;
    if (this.consumerTag) {
      await this.channel.cancel(this.consumerTag);
      this.consumerTag = null;
    }
  }

  async resume(): Promise<void> {
    if (!this.paused && this.consumerTag) return;
    await this.start();
  }

  async drain(): Promise<void> {
    await this.pause();
    if (this.inFlight === 0) return;
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  getMetrics(): QueueWorkerMetrics {
    return {
      ...this.metrics,
      inFlight: this.inFlight,
      paused: this.paused
    };
  }

  async handleRawMessage(msg: ConsumeMessage): Promise<void> {
    this.inFlight += 1;
    const headers = (msg.properties.headers ?? {}) as Record<string, unknown>;
    const attempt = Number(headers['x-retry-attempt'] ?? 0);
    const correlationId =
      typeof msg.properties.correlationId === 'string'
        ? msg.properties.correlationId
        : undefined;

    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.content.toString('utf8'));
      } catch (parseErr) {
        throw new PermanentError(
          `Invalid JSON payload: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
        );
      }

      await this.options.handler(parsed, {
        attempt,
        correlationId,
        routingKey: msg.fields.routingKey,
        headers
      });
      this.channel.ack(msg);
      this.metrics.processedTotal += 1;
    } catch (err) {
      this.options.onError?.(err, { queue: this.options.queue, attempt });
      const classification = classifyError(err);
      const reason = err instanceof Error ? err.message : String(err);

      const contentType =
        typeof msg.properties.contentType === 'string'
          ? msg.properties.contentType
          : 'application/json';

      if (classification === 'PERMANENT' || attempt >= this.maxRetries) {
        this.channel.publish(DLX_EXCHANGE, dlqName(this.options.queue), msg.content, {
          persistent: true,
          contentType,
          correlationId,
          headers: {
            ...headers,
            'x-failure-reason': reason.slice(0, 500),
            'x-failure-class': classification,
            'x-failed-at': this.options.clock.nowIso(),
            'x-retry-attempt': attempt,
            'x-original-queue': this.options.queue
          }
        });
        this.channel.ack(msg);
        this.metrics.dlqTotal += 1;
      } else {
        const nextAttempt = (attempt + 1) as 1 | 2 | 3;
        const retryRoutingKey = retryQueueName(this.options.queue, nextAttempt);
        const delayMs = computeRetryDelayMs(nextAttempt);
        this.channel.publish(RETRY_EXCHANGE, retryRoutingKey, msg.content, {
          persistent: true,
          contentType,
          correlationId,
          expiration: String(delayMs),
          headers: {
            ...headers,
            'x-retry-attempt': nextAttempt,
            'x-last-error': reason.slice(0, 500),
            'x-original-queue': this.options.queue
          }
        });
        this.channel.ack(msg);
        this.metrics.retriedTotal += 1;
      }
    } finally {
      this.inFlight -= 1;
      if (this.inFlight === 0 && this.drainWaiters.length > 0) {
        const waiters = this.drainWaiters;
        this.drainWaiters = [];
        for (const w of waiters) w();
      }
    }
  }
}
