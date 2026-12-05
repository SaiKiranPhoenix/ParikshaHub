import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import pino from 'pino';
import {
  createServiceMetrics,
  createTraceparent,
  extractAmqpTraceContext,
  injectAmqpTraceHeaders,
  nextChildTraceparent,
  parseTraceparent
} from '../src/index.js';

describe('@parikshahub/telemetry', () => {
  it('generates, parses, and propagates W3C traceparent across HTTP and AMQP headers', () => {
    const root = createTraceparent();
    const parsed = parseTraceparent(root);
    expect(parsed).not.toBeNull();

    const child = nextChildTraceparent(root);
    const childParsed = parseTraceparent(child);
    expect(childParsed?.traceId).toBe(parsed?.traceId);
    expect(childParsed?.spanId).not.toBe(parsed?.spanId);

    const headers = injectAmqpTraceHeaders({}, { correlationId: 'corr-42', traceparent: child });
    const extracted = extractAmqpTraceContext(headers);
    expect(extracted.correlationId).toBe('corr-42');
    expect(parseTraceparent(extracted.traceparent)?.traceId).toBe(parsed?.traceId);
  });

  it('creates Prometheus registry and redacts PII fields in logs', async () => {
    const metrics = createServiceMetrics('test_svc');
    metrics.httpRequestsTotal.inc({ method: 'GET', route: '/healthz', status: '200' });
    const text = await metrics.registry.metrics();
    expect(text).toContain('http_requests_total');

    const lines: string[] = [];
    const dest = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      }
    });
    const logger = pino({ redact: { paths: ['mobile', 'dob'], censor: '[REDACTED]' } }, dest);
    logger.info({ correlationId: 'c1', mobile: '9999999999', dob: '1999-01-01' }, 'login');
    expect(lines[0]).not.toContain('9999999999');
    expect(lines[0]).not.toContain('1999-01-01');
  });
});
