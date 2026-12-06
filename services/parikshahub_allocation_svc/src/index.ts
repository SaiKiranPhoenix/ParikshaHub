import path from 'node:path';
import amqplib from 'amqplib';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { EVENTS_EXCHANGE } from '@parikshahub/events';
import { AmqpOutboxPublisher, OutboxRelay, PgOutboxBatchRunner } from '@parikshahub/outbox';
import { QueueWorker } from '@parikshahub/queue';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { AllocationService } from './service.js';

const ALLOCATION_EVENTS_QUEUE = 'allocation.events';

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

  const allocation = new AllocationService({ clock, pool: db.pool });

  let amqpConn: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
  let relay: OutboxRelay | null = null;
  let worker: QueueWorker | null = null;

  if (config.RABBITMQ_URL) {
    try {
      amqpConn = await amqplib.connect(config.RABBITMQ_URL);
      amqpConn.on('error', (err) => {
        logger.error({ err }, 'RabbitMQ connection error in allocation_svc');
      });

      const confirmChannel = await amqpConn.createConfirmChannel();
      await confirmChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

      const publisher = new AmqpOutboxPublisher(confirmChannel, EVENTS_EXCHANGE);
      const batchRunner = new PgOutboxBatchRunner(db.pool, publisher, clock);
      relay = new OutboxRelay(batchRunner, {
        pollIntervalMs: config.OUTBOX_POLL_MS,
        onError: (err) => {
          logger.error({ err }, 'allocation_svc OutboxRelay tick failed');
        }
      });
      relay.start();

      const consumerChannel = await amqpConn.createChannel();
      await consumerChannel.checkQueue(ALLOCATION_EVENTS_QUEUE);
      worker = new QueueWorker(consumerChannel, {
        queue: ALLOCATION_EVENTS_QUEUE,
        concurrency: 10,
        clock,
        handler: async (payload) => {
          await allocation.consumeReplicaEvent(payload);
        },
        onError: (err, ctx) => {
          logger.warn({ err, ctx }, 'allocation_svc worker message error');
        }
      });
      await worker.start();
      logger.info('allocation_svc OutboxRelay and QueueWorker started on RabbitMQ');
    } catch (err) {
      logger.error({ err }, 'Failed to initialize RabbitMQ in allocation_svc');
    }
  }

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    allocation,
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
    logger.info({ port: config.PORT }, 'allocation service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    if (clock instanceof RemoteClock) clock.stop();
    if (relay) relay.stop();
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
