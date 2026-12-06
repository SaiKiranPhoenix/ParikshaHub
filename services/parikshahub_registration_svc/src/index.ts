import path from 'node:path';
import amqplib from 'amqplib';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { ExamConfigWindowDto } from '@parikshahub/contracts';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { EVENTS_EXCHANGE } from '@parikshahub/events';
import { AmqpOutboxPublisher, OutboxRelay, PgOutboxBatchRunner } from '@parikshahub/outbox';
import { QueueWorker } from '@parikshahub/queue';
import { ObjectStorage } from '@parikshahub/storage';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { RegistrationService } from './service.js';

const REGISTRATION_EVENTS_QUEUE = 'registration.events';

async function syncInitialExamWindow(
  controlUrl: string,
  registration: RegistrationService,
  logger: ReturnType<typeof createLogger>
): Promise<void> {
  try {
    const res = await fetch(`${controlUrl.replace(/\/$/, '')}/exam-configs/current`, {
      signal: AbortSignal.timeout(2_500)
    });
    if (!res.ok) return;
    const data = (await res.json()) as { window?: unknown };
    const parsed = ExamConfigWindowDto.safeParse(data.window);
    if (parsed.success) {
      registration.applyExamConfigWindow(parsed.data);
      logger.info({ window: parsed.data }, 'Synced registration window from control_svc');
    }
  } catch (err) {
    logger.warn({ err }, 'Could not sync initial exam config window; using default window');
  }
}

async function main() {
  const config = getConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });
  const clock = config.CONTROL_SVC_URL
    ? new RemoteClock({
        controlUrl: config.CONTROL_SVC_URL,
        onError: (err) => {
          logger.warn({ err }, 'RemoteClock sync failed');
        }
      })
    : new SystemClock();

  if (clock instanceof RemoteClock) {
    await clock.start();
  }

  const db = createDbPool(config.DATABASE_URL);
  await runSqlMigrations(db.pool, path.resolve(import.meta.dirname, '..', 'migrations'));

  const storage =
    config.S3_ENDPOINT && config.S3_ACCESS_KEY && config.S3_SECRET_KEY
      ? new ObjectStorage({
          endpoint: config.S3_ENDPOINT,
          region: config.S3_REGION,
          accessKeyId: config.S3_ACCESS_KEY,
          secretAccessKey: config.S3_SECRET_KEY,
          forcePathStyle: true
        })
      : undefined;

  const registration = new RegistrationService({
    clock,
    pool: db.pool,
    storage,
    fieldEncryptionKey: config.FIELD_ENCRYPTION_KEY,
    piiHmacSecret: config.PII_HMAC_SECRET
  });
  await registration.migratePlaintextPiiRows();

  if (config.CONTROL_SVC_URL) {
    await syncInitialExamWindow(config.CONTROL_SVC_URL, registration, logger);
  }

  let amqpConn: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
  let relay: OutboxRelay | null = null;
  let worker: QueueWorker | null = null;

  if (config.RABBITMQ_URL) {
    try {
      amqpConn = await amqplib.connect(config.RABBITMQ_URL);
      amqpConn.on('error', (err) => {
        logger.error({ err }, 'RabbitMQ connection error in registration_svc');
      });

      const confirmChannel = await amqpConn.createConfirmChannel();
      await confirmChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

      const publisher = new AmqpOutboxPublisher(confirmChannel, EVENTS_EXCHANGE);
      const batchRunner = new PgOutboxBatchRunner(db.pool, publisher, clock);
      relay = new OutboxRelay(batchRunner, {
        pollIntervalMs: config.OUTBOX_POLL_MS,
        onError: (err) => {
          logger.error({ err }, 'OutboxRelay tick failed');
        }
      });
      relay.start();

      const consumerChannel = await amqpConn.createChannel();
      try {
        await consumerChannel.checkQueue(REGISTRATION_EVENTS_QUEUE);
      } catch {
        const ch = await amqpConn.createChannel();
        await ch.assertQueue(REGISTRATION_EVENTS_QUEUE, {
          durable: true,
          arguments: { 'x-queue-type': 'quorum' }
        });
        await ch.close();
      }
      await consumerChannel.bindQueue(REGISTRATION_EVENTS_QUEUE, EVENTS_EXCHANGE, 'payment.fee.#');
      await consumerChannel.bindQueue(
        REGISTRATION_EVENTS_QUEUE,
        EVENTS_EXCHANGE,
        'allocation.run.completed.*'
      );
      await consumerChannel.bindQueue(
        REGISTRATION_EVENTS_QUEUE,
        EVENTS_EXCHANGE,
        'control.exam-config.published.*'
      );

      worker = new QueueWorker(consumerChannel, {
        queue: REGISTRATION_EVENTS_QUEUE,
        concurrency: 8,
        clock,
        handler: async (payload) => {
          await registration.handleBrokerEvent(payload);
        },
        onError: (err, ctx) => {
          logger.error({ err, ctx }, 'registration_svc worker handler error');
        }
      });
      await worker.start();
      logger.info('registration_svc OutboxRelay and QueueWorker started on RabbitMQ');
    } catch (err) {
      logger.error({ err }, 'Failed to initialize RabbitMQ outbox/worker on startup');
    }
  }

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    registration,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    },
    getOutboxMetrics: () => relay?.getMetrics() ?? { publishedTotal: 0, failedTotal: 0, pendingCount: 0, maxLagSeconds: 0 },
    getWorkerMetrics: () => worker?.getMetrics() ?? { processedTotal: 0, retriedTotal: 0, dlqTotal: 0, inFlight: 0, paused: false }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'registration service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    relay?.stop();
    if (clock instanceof RemoteClock) clock.stop();
    const cleanup = async () => {
      if (worker) await worker.drain();
      if (amqpConn) await amqpConn.close().catch(() => undefined);
      await db.close();
    };
    server.close(() => {
      void cleanup().then(() => process.exit(0));
    });
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

void main();
