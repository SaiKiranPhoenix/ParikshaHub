import { randomBytes } from 'node:crypto';
import pino, { type Logger as PinoLogger } from 'pino';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export type Logger = PinoLogger;

export interface CreateLoggerOptions {
  service: string;
  level?: string;
  destination?: pino.DestinationStream;
}

const PII_REDACT_PATHS = [
  'dob',
  'dateOfBirth',
  'mobile',
  'phone',
  'email',
  'password',
  'otp',
  'token',
  'authorization',
  '*.dob',
  '*.dateOfBirth',
  '*.mobile',
  '*.phone',
  '*.email',
  '*.password',
  '*.otp',
  '*.token'
];

export function createLogger(options: CreateLoggerOptions): Logger {
  const opts: pino.LoggerOptions = {
    name: options.service,
    level: options.level ?? process.env.LOG_LEVEL ?? 'info',
    redact: {
      paths: PII_REDACT_PATHS,
      censor: '[REDACTED]'
    },
    base: { service: options.service }
  };
  return options.destination ? pino(opts, options.destination) : pino(opts);
}

export function childLogger(
  logger: Logger,
  context: { correlationId?: string; traceparent?: string; [k: string]: unknown }
): Logger {
  return logger.child(context);
}

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
}

export function createTraceparent(existingTraceId?: string): string {
  const traceId =
    existingTraceId && /^[0-9a-f]{32}$/.test(existingTraceId)
      ? existingTraceId
      : randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  return `00-${traceId}-${spanId}-01`;
}

export function parseTraceparent(header: string | undefined | null): TraceContext | null {
  if (!header) return null;
  const match = TRACEPARENT_REGEX.exec(header.trim().toLowerCase());
  if (!match?.[1] || !match[2] || !match[3]) return null;
  if (match[1] === '0'.repeat(32) || match[2] === '0'.repeat(16)) return null;
  return {
    traceId: match[1],
    spanId: match[2],
    traceFlags: match[3]
  };
}

export function nextChildTraceparent(incomingHeader?: string | null): string {
  const parsed = parseTraceparent(incomingHeader);
  return createTraceparent(parsed?.traceId);
}

export function extractAmqpTraceContext(headers: Record<string, unknown> | undefined): {
  traceparent: string;
  correlationId?: string;
} {
  const rawTp = typeof headers?.traceparent === 'string' ? headers.traceparent : undefined;
  const rawCorr =
    typeof headers?.['x-correlation-id'] === 'string'
      ? headers['x-correlation-id']
      : typeof headers?.correlationId === 'string'
        ? headers.correlationId
        : undefined;
  return {
    traceparent: nextChildTraceparent(rawTp),
    correlationId: rawCorr
  };
}

export function injectAmqpTraceHeaders(
  headers: Record<string, unknown>,
  ctx: { correlationId?: string; traceparent?: string | null }
): Record<string, unknown> {
  return {
    ...headers,
    ...(ctx.correlationId ? { 'x-correlation-id': ctx.correlationId } : {}),
    ...(ctx.traceparent ? { traceparent: ctx.traceparent } : {})
  };
}

export interface ServiceMetrics {
  registry: Registry;
  httpRequestsTotal: Counter<'method' | 'route' | 'status'>;
  httpRequestDurationSeconds: Histogram<'method' | 'route' | 'status'>;
  outboxPendingGauge: Gauge;
  outboxLagSecondsGauge: Gauge;
  invariantViolationsTotal: Counter<'service' | 'invariant'>;
}

export function createServiceMetrics(serviceName: string): ServiceMetrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service: serviceName });
  collectDefaultMetrics({ register: registry });

  const httpRequestsTotal = new Counter({
    name: 'http_requests_total',
    help: 'Total HTTP requests processed',
    labelNames: ['method', 'route', 'status'],
    registers: [registry]
  });

  const httpRequestDurationSeconds = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request latency in seconds',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry]
  });

  const outboxPendingGauge = new Gauge({
    name: 'outbox_pending_events',
    help: 'Number of unpublished outbox events',
    registers: [registry]
  });

  const outboxLagSecondsGauge = new Gauge({
    name: 'outbox_max_lag_seconds',
    help: 'Age in seconds of the oldest unpublished outbox event',
    registers: [registry]
  });

  const invariantViolationsTotal = new Counter({
    name: 'invariant_violations_total',
    help: 'Total invariant check violations detected',
    labelNames: ['service', 'invariant'],
    registers: [registry]
  });

  return {
    registry,
    httpRequestsTotal,
    httpRequestDurationSeconds,
    outboxPendingGauge,
    outboxLagSecondsGauge,
    invariantViolationsTotal
  };
}
