import { z } from 'zod';
import type { Clock } from '@parikshahub/clock';
import {
  EVENT_SCHEMAS,
  IsoDateTimeSchema,
  UuidSchema,
  type EventPayload,
  type EventTypeName
} from '@parikshahub/contracts';
import { newUuidV7 } from '@parikshahub/ids';

export const EVENTS_EXCHANGE = 'parikshahub.events';
export const RETRY_EXCHANGE = 'parikshahub.retry';
export const DLX_EXCHANGE = 'parikshahub.dlx';

export const RETRY_DELAYS_MS = [5_000, 30_000, 300_000] as const;

export function queueName(consumer: string, purpose: string): string {
  return `${consumer}.${purpose}`;
}

export function retryQueueName(baseQueue: string, attemptTier: 1 | 2 | 3): string {
  return `${baseQueue}.retry.${String(attemptTier)}`;
}

export function dlqName(baseQueue: string): string {
  return `${baseQueue}.dlq`;
}

export function urgentQueueName(baseQueue: string): string {
  return `${baseQueue}.urgent`;
}

export function bulkQueueName(baseQueue: string): string {
  return `${baseQueue}.bulk`;
}

export const EventEnvelopeSchema = z.object({
  id: UuidSchema,
  type: z.string().min(3),
  version: z.number().int().positive(),
  occurredAt: IsoDateTimeSchema,
  producer: z.string().min(1),
  aggregateId: z.string().min(1),
  aggregateVersion: z.number().int().positive(),
  correlationId: z.string().min(1),
  causationId: z.string().min(1).nullable(),
  traceparent: z.string().min(1).nullable(),
  payload: z.record(z.unknown())
});

export type EventEnvelope<TPayload = Record<string, unknown>> = Omit<
  z.infer<typeof EventEnvelopeSchema>,
  'payload'
> & {
  payload: TPayload;
};

export interface BuildEventOptions<TType extends EventTypeName> {
  type: TType;
  producer: string;
  aggregateId: string;
  aggregateVersion: number;
  correlationId: string;
  causationId?: string | null;
  traceparent?: string | null;
  payload: EventPayload<TType>;
  clock: Clock;
}

export function extractEventVersion(type: string): number {
  const match = /\.v(\d+)$/.exec(type);
  if (!match?.[1]) {
    throw new Error(`Event type must end with .v<N>, got: ${type}`);
  }
  return Number.parseInt(match[1], 10);
}

export function buildEventEnvelope<TType extends EventTypeName>(
  opts: BuildEventOptions<TType>
): EventEnvelope<EventPayload<TType>> {
  const schema = EVENT_SCHEMAS[opts.type];
  const validatedPayload = schema.parse(opts.payload) as EventPayload<TType>;
  return {
    id: newUuidV7(opts.clock.nowMs()),
    type: opts.type,
    version: extractEventVersion(opts.type),
    occurredAt: opts.clock.nowIso(),
    producer: opts.producer,
    aggregateId: opts.aggregateId,
    aggregateVersion: opts.aggregateVersion,
    correlationId: opts.correlationId,
    causationId: opts.causationId ?? null,
    traceparent: opts.traceparent ?? null,
    payload: validatedPayload
  };
}

export function validateEventEnvelope(raw: unknown): EventEnvelope {
  const envelope = EventEnvelopeSchema.parse(raw);
  if (envelope.type in EVENT_SCHEMAS) {
    const schema = EVENT_SCHEMAS[envelope.type as EventTypeName];
    schema.parse(envelope.payload);
  }
  return envelope;
}

export function parseTypedEvent<TType extends EventTypeName>(
  expectedType: TType,
  raw: unknown
): EventEnvelope<EventPayload<TType>> {
  const env = validateEventEnvelope(raw);
  if (env.type !== expectedType) {
    throw new Error(`Expected event type ${expectedType}, got ${env.type}`);
  }
  return env as EventEnvelope<EventPayload<TType>>;
}
