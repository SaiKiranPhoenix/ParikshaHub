import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

describe('Section 8 Infrastructure & One-Command Compose Verification (INF-01..INF-21)', () => {
  const expectedDbs = [
    'identity',
    'registration',
    'payments',
    'allocation',
    'admitcard',
    'scanning',
    'attendance',
    'answerkey',
    'scoring',
    'merit',
    'results',
    'notification',
    'department',
    'query',
    'audit',
    'control'
  ];

  it('INF-03 & INF-04: init-databases.sh and migrate-all.sh cover all 16 isolated DBs and roles', () => {
    const initSh = readRepoFile('infra/postgres/init-databases.sh');
    const migrateSh = readRepoFile('infra/postgres/migrate-all.sh');

    for (const svc of expectedDbs) {
      expect(initSh).toContain(`"${svc}:`);
      expect(migrateSh).toContain(`"${svc}:`);
      expect(
        fs.existsSync(path.join(ROOT, `services/parikshahub_${svc}_svc/migrations/001_init.sql`))
      ).toBe(true);
    }
    expect(initSh).toContain('REVOKE ALL ON DATABASE');
    expect(migrateSh).toContain('schema_migrations');
  });

  it('INF-05 & INF-13: RabbitMQ definitions.json defines 3 retry tiers + DLQ + bindings for all work queues', () => {
    const defs = JSON.parse(readRepoFile('infra/rabbitmq/definitions.json')) as {
      exchanges: Array<{ name: string }>;
      queues: Array<{ name: string; arguments?: Record<string, unknown> }>;
      bindings: Array<{ source: string; destination: string; routing_key: string }>;
      policies: Array<{ name: string; definition?: Record<string, unknown> }>;
    };

    const exchangeNames = defs.exchanges.map((e) => e.name);
    expect(exchangeNames).toEqual(
      expect.arrayContaining(['parikshahub.events', 'parikshahub.retry', 'parikshahub.dlx'])
    );

    const queueNames = new Set(defs.queues.map((q) => q.name));
    const retryBindings = new Set(
      defs.bindings.filter((b) => b.source === 'parikshahub.retry').map((b) => b.destination)
    );
    const dlqBindings = new Set(
      defs.bindings.filter((b) => b.source === 'parikshahub.dlx').map((b) => b.destination)
    );

    const workQueues = [
      'registration.events',
      'payments.events',
      'allocation.events',
      'admitcard.events',
      'admitcard.render.urgent',
      'admitcard.render.bulk',
      'scanning.omr',
      'attendance.events',
      'answerkey.events',
      'scoring.events',
      'scoring.rescore',
      'merit.events',
      'results.events',
      'notification.events',
      'department.events',
      'query.projector',
      'audit.ledger'
    ];

    for (const q of workQueues) {
      expect(queueNames.has(q)).toBe(true);
      expect(queueNames.has(`${q}.retry.1`)).toBe(true);
      expect(queueNames.has(`${q}.retry.2`)).toBe(true);
      expect(queueNames.has(`${q}.retry.3`)).toBe(true);
      expect(queueNames.has(`${q}.dlq`)).toBe(true);
      expect(retryBindings.has(`${q}.retry.1`)).toBe(true);
      expect(retryBindings.has(`${q}.retry.2`)).toBe(true);
      expect(retryBindings.has(`${q}.retry.3`)).toBe(true);
      expect(dlqBindings.has(`${q}.dlq`)).toBe(true);
    }

    const backpressurePolicy = defs.policies.find((p) => p.name === 'work-queue-backpressure');
    expect(backpressurePolicy?.definition?.overflow).toBe('reject-publish');

    const plugins = readRepoFile('infra/rabbitmq/enabled_plugins');
    expect(plugins).toContain('rabbitmq_prometheus');
  });

  it('INF-06 & INF-07: Redis configs and MinIO init-buckets enforce eviction, AOF, versioning, and CORS', () => {
    const redisCache = readRepoFile('infra/redis/redis-cache.conf');
    const redisState = readRepoFile('infra/redis/redis-state.conf');
    const minioInit = readRepoFile('infra/minio/init-buckets.sh');

    expect(redisCache).toContain('maxmemory-policy allkeys-lru');
    expect(redisState).toContain('maxmemory-policy noeviction');
    expect(redisState).toContain('appendonly yes');

    for (const bucket of ['sheets', 'cards', 'photos', 'exports', 'results']) {
      expect(minioInit).toContain(bucket);
    }
    expect(minioInit).toContain('mc version enable local/sheets');
    expect(minioInit).toContain('cors_allow_origin');
  });

  it('INF-01..INF-18: docker-compose.yml wires migrator, seed, ops-sidecar, obs, tools, loadtest, and resource limits', () => {
    const compose = readRepoFile('docker-compose.yml');

    expect(compose).toContain('migrator:');
    expect(compose).toContain('condition: service_completed_successfully');
    expect(compose).toContain('seed:');
    expect(compose).toContain('parikshahub-ops-sidecar:');
    expect(compose).toContain('profiles: ["obs"]');
    expect(compose).toContain('profiles: ["tools"]');
    expect(compose).toContain('profiles: ["scenarios"]');
    expect(compose).toContain('profiles: ["loadtest"]');
    expect(compose).toContain('MINIO_API_CORS_ALLOW_ORIGIN');
    expect(compose).toContain('SIM_PAYMENT_URL: http://parikshahub-sim-payment-svc:3000');
    expect(compose).toContain('deploy:');
    expect(compose).toContain('pgdata:');
    expect(compose).toContain('redis_state_data:');
    expect(compose).toContain('rabbitmq_data:');
    expect(compose).toContain('minio_data:');

    const prom = readRepoFile('infra/obs/prometheus.yml');
    expect(prom).toContain('rabbitmq:15692');
    for (const svc of expectedDbs) {
      expect(prom).toContain(`parikshahub-${svc}-svc:3000`);
    }

    const grafanaDs = readRepoFile('infra/obs/grafana/provisioning/datasources/datasources.yml');
    expect(grafanaDs).toContain('http://prometheus:9090');
    expect(grafanaDs).toContain('http://jaeger:16686');

    const dashboard = JSON.parse(
      readRepoFile('infra/obs/grafana/dashboards/parikshahub-overview.json')
    ) as { panels: unknown[] };
    expect(dashboard.panels.length).toBeGreaterThanOrEqual(4);
  });
});
