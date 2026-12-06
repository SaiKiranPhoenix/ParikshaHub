import path from 'node:path';
import amqplib from 'amqplib';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { EVENTS_EXCHANGE } from '@parikshahub/events';
import { newUuidV7 } from '@parikshahub/ids';
import { AmqpOutboxPublisher, OutboxRelay, PgOutboxBatchRunner } from '@parikshahub/outbox';
import { QueueWorker } from '@parikshahub/queue';
import { ObjectStorage } from '@parikshahub/storage';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { AdmitCardService } from './service.js';

const ADMITCARD_EVENTS_QUEUE = 'admitcard.events';
const ADMITCARD_URGENT_QUEUE = 'admitcard.render.urgent';
const ADMITCARD_BULK_QUEUE = 'admitcard.render.bulk';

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

  const admitCard = new AdmitCardService({ clock, storage, pool: db.pool });
  const workerId = `${config.SERVICE_NAME}:${newUuidV7(clock.nowMs()).slice(0, 8)}`;

  let amqpConn: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
  let relay: OutboxRelay | null = null;
  let eventsWorker: QueueWorker | null = null;
  let urgentWorker: QueueWorker | null = null;
  let bulkWorker: QueueWorker | null = null;

  if (config.RABBITMQ_URL) {
    try {
      amqpConn = await amqplib.connect(config.RABBITMQ_URL);
      amqpConn.on('error', (err) => {
        logger.error({ err }, 'RabbitMQ connection error in admitcard_svc');
      });

      const confirmChannel = await amqpConn.createConfirmChannel();
      await confirmChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

      const publisher = new AmqpOutboxPublisher(confirmChannel, EVENTS_EXCHANGE);
      const batchRunner = new PgOutboxBatchRunner(db.pool, publisher, clock);
      relay = new OutboxRelay(batchRunner, {
        pollIntervalMs: config.OUTBOX_POLL_MS,
        onError: (err) => {
          logger.error({ err }, 'admitcard_svc OutboxRelay tick failed');
        }
      });
      relay.start();

      const publishToLane = async (routingKey: string, payload: unknown, correlationId: string) => {
        await new Promise<void>((resolve, reject) => {
          confirmChannel.publish(
            EVENTS_EXCHANGE,
            routingKey,
            Buffer.from(JSON.stringify(payload), 'utf8'),
            {
              persistent: true,
              contentType: 'application/json',
              correlationId
            },
            (err) => {
              if (err) reject(err instanceof Error ? err : new Error(String(err)));
              else resolve();
            }
          );
        });
      };

      admitCard.setLanePublishers({
        publishUrgent: async (job) => {
          await publishToLane(ADMITCARD_URGENT_QUEUE, { jobId: job.id }, job.id);
        },
        publishBulk: async (part) => {
          await publishToLane(ADMITCARD_BULK_QUEUE, part, part.partitionId);
        }
      });

      const eventsCh = await amqpConn.createChannel();
      await eventsCh.checkQueue(ADMITCARD_EVENTS_QUEUE);
      eventsWorker = new QueueWorker(eventsCh, {
        queue: ADMITCARD_EVENTS_QUEUE,
        concurrency: 10,
        clock,
        handler: async (payload) => {
          await admitCard.consumeDomainEvent(payload);
        },
        onError: (err, ctx) => {
          logger.warn({ err, ctx }, 'admitcard_svc events worker error');
        }
      });
      await eventsWorker.start();

      // Dedicated urgent worker lane (ADM-10)
      const urgentCh = await amqpConn.createChannel();
      await urgentCh.checkQueue(ADMITCARD_URGENT_QUEUE);
      urgentWorker = new QueueWorker(urgentCh, {
        queue: ADMITCARD_URGENT_QUEUE,
        concurrency: 8,
        clock,
        handler: async (payload, ctx) => {
          const obj = payload as { jobId?: string };
          if (obj.jobId) {
            await admitCard.processUrgentJob(obj.jobId, ctx.correlationId ?? obj.jobId);
          }
        },
        onError: (err, ctx) => {
          logger.warn({ err, ctx }, 'admitcard_svc urgent lane error');
        }
      });
      await urgentWorker.start();

      // Dedicated bulk worker lane (ADM-06, ADM-10)
      const bulkCh = await amqpConn.createChannel();
      await bulkCh.checkQueue(ADMITCARD_BULK_QUEUE);
      bulkWorker = new QueueWorker(bulkCh, {
        queue: ADMITCARD_BULK_QUEUE,
        concurrency: 4,
        clock,
        handler: async (payload, ctx) => {
          const obj = payload as { partitionId?: string };
          if (obj.partitionId) {
            await admitCard.processPartitionByIdPg(
              obj.partitionId,
              workerId,
              ctx.correlationId ?? obj.partitionId
            );
          }
        },
        onError: (err, ctx) => {
          logger.warn({ err, ctx }, 'admitcard_svc bulk lane error');
        }
      });
      await bulkWorker.start();

      logger.info('admitcard_svc OutboxRelay + events/urgent/bulk QueueWorkers started on RabbitMQ');
    } catch (err) {
      logger.error({ err }, 'Failed to initialize RabbitMQ in admitcard_svc');
    }
  }

  const leaseSweeper = setInterval(() => {
    void admitCard.sweepExpiredLeasesPg();
    void admitCard.tickScheduledRuns();
  }, config.LEASE_SWEEP_MS);
  leaseSweeper.unref();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    admitCard,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    },
    getInfraStats: () => ({
      outbox: relay?.getMetrics(),
      eventsWorker: eventsWorker?.getMetrics(),
      urgentWorker: urgentWorker?.getMetrics(),
      bulkWorker: bulkWorker?.getMetrics()
    })
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'admitcard service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    clearInterval(leaseSweeper);
    relay?.stop();
    if (clock instanceof RemoteClock) clock.stop();
    const drainAll = async () => {
      if (urgentWorker) await urgentWorker.drain();
      if (bulkWorker) await bulkWorker.drain();
      if (eventsWorker) await eventsWorker.drain();
      if (amqpConn) await amqpConn.close().catch(() => undefined);
      await db.close();
    };
    server.close(() => {
      void drainAll().finally(() => process.exit(0));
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
