import path from 'node:path';
import amqplib from 'amqplib';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { EVENTS_EXCHANGE } from '@parikshahub/events';
import { AmqpOutboxPublisher, OutboxRelay, PgOutboxBatchRunner } from '@parikshahub/outbox';
import { QueueWorker } from '@parikshahub/queue';
import { ObjectStorage } from '@parikshahub/storage';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { ScanningService } from './service.js';

const SCANNING_OMR_QUEUE = 'scanning.omr';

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

  const scanning = new ScanningService({
    clock,
    storage,
    pool: db.pool,
    hubRateCapacity: config.HUB_RATE_CAPACITY,
    hubRateRefillPerSec: config.HUB_RATE_REFILL_PER_SEC,
    maxConcurrentSessionsPerHub: config.MAX_CONCURRENT_SESSIONS_PER_HUB
  });

  let amqpConn: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
  let relay: OutboxRelay | null = null;
  let worker: QueueWorker | null = null;

  if (config.RABBITMQ_URL) {
    try {
      amqpConn = await amqplib.connect(config.RABBITMQ_URL);
      amqpConn.on('error', (err) => {
        logger.error({ err }, 'RabbitMQ connection error in scanning_svc');
      });

      const confirmChannel = await amqpConn.createConfirmChannel();
      await confirmChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

      const publisher = new AmqpOutboxPublisher(confirmChannel, EVENTS_EXCHANGE);
      const batchRunner = new PgOutboxBatchRunner(db.pool, publisher, clock);
      relay = new OutboxRelay(batchRunner, {
        pollIntervalMs: config.OUTBOX_POLL_MS,
        onError: (err) => {
          logger.error({ err }, 'scanning_svc OutboxRelay tick failed');
        }
      });
      relay.start();

      const consumerCh = await amqpConn.createChannel();
      await consumerCh.checkQueue(SCANNING_OMR_QUEUE);
      worker = new QueueWorker(consumerCh, {
        queue: SCANNING_OMR_QUEUE,
        concurrency: 10,
        clock,
        handler: async (payload) => {
          await scanning.consumeBrokerEvent(payload);
        },
        onError: (err, ctx) => {
          logger.warn({ err, ctx }, 'scanning_svc OMR worker error');
        }
      });
      await worker.start();
      scanning.setAsyncOmrMode(true);
      logger.info('scanning_svc OutboxRelay and QueueWorker started on RabbitMQ');
    } catch (err) {
      logger.error({ err }, 'Failed to initialize RabbitMQ in scanning_svc');
    }
  }

  const leaseSweeper = setInterval(() => {
    void scanning.sweepExpiredReviewLeases();
  }, config.REVIEW_LEASE_SWEEP_MS);
  leaseSweeper.unref();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    scanning,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    },
    getInfraStats: () => ({
      outbox: relay?.getMetrics(),
      worker: worker?.getMetrics()
    })
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'scanning service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    clearInterval(leaseSweeper);
    relay?.stop();
    if (clock instanceof RemoteClock) clock.stop();
    const drainAndExit = async () => {
      if (worker) await worker.drain();
      if (amqpConn) await amqpConn.close().catch(() => undefined);
      await db.close();
    };
    server.close(() => {
      void drainAndExit().finally(() => process.exit(0));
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
