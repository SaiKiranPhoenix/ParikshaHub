import path from 'node:path';
import amqplib from 'amqplib';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { ExamConfigWindowDto } from '@parikshahub/contracts';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { EVENTS_EXCHANGE } from '@parikshahub/events';
import { AmqpOutboxPublisher, OutboxRelay, PgOutboxBatchRunner } from '@parikshahub/outbox';
import { QueueWorker } from '@parikshahub/queue';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { AnswerKeyService } from './service.js';

const ANSWERKEY_EVENTS_QUEUE = 'answerkey.events';
const DEFAULT_CYCLE = '01950000-0000-7000-8000-000000000001';

async function syncInitialWindow(
  controlUrl: string,
  answerKey: AnswerKeyService,
  logger: ReturnType<typeof createLogger>
): Promise<void> {
  try {
    const res = await fetch(`${controlUrl.replace(/\/$/, '')}/exam-configs/current`, {
      signal: AbortSignal.timeout(2_500)
    });
    if (!res.ok) return;
    const data = (await res.json()) as { examCycleId?: string; windows?: unknown; window?: unknown };
    const parsed = ExamConfigWindowDto.safeParse(data.windows ?? data.window);
    if (parsed.success) {
      await answerKey.setObjectionWindowAsync(
        data.examCycleId ?? DEFAULT_CYCLE,
        parsed.data.objectionOpenAt,
        parsed.data.objectionCloseAt
      );
      logger.info({ objectionCloseAt: parsed.data.objectionCloseAt }, 'Synced objection window from control_svc');
    }
  } catch (err) {
    logger.warn({ err }, 'Could not sync initial exam config in answerkey_svc');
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

  const answerKey = new AnswerKeyService({ clock, pool: db.pool });
  if (config.CONTROL_SVC_URL) {
    await syncInitialWindow(config.CONTROL_SVC_URL, answerKey, logger);
  }

  let amqpConn: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
  let relay: OutboxRelay | null = null;
  let worker: QueueWorker | null = null;

  if (config.RABBITMQ_URL) {
    try {
      amqpConn = await amqplib.connect(config.RABBITMQ_URL);
      amqpConn.on('error', (err) => {
        logger.error({ err }, 'RabbitMQ connection error in answerkey_svc');
      });

      const confirmChannel = await amqpConn.createConfirmChannel();
      await confirmChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

      const publisher = new AmqpOutboxPublisher(confirmChannel, EVENTS_EXCHANGE);
      const batchRunner = new PgOutboxBatchRunner(db.pool, publisher, clock);
      relay = new OutboxRelay(batchRunner, {
        pollIntervalMs: config.OUTBOX_POLL_MS,
        onError: (err) => {
          logger.error({ err }, 'answerkey_svc OutboxRelay tick failed');
        }
      });
      relay.start();

      const consumerCh = await amqpConn.createChannel();
      await consumerCh.checkQueue(ANSWERKEY_EVENTS_QUEUE);
      worker = new QueueWorker(consumerCh, {
        queue: ANSWERKEY_EVENTS_QUEUE,
        concurrency: 10,
        clock,
        handler: async (payload) => {
          await answerKey.consumeBrokerEvent(payload);
        },
        onError: (err, ctx) => {
          logger.warn({ err, ctx }, 'answerkey_svc worker error');
        }
      });
      await worker.start();
      logger.info('answerkey_svc OutboxRelay and QueueWorker started on RabbitMQ');
    } catch (err) {
      logger.error({ err }, 'Failed to initialize RabbitMQ in answerkey_svc');
    }
  }

  const schedTimer = setInterval(() => {
    void answerKey.tickScheduledPublishes('key-sched-tick');
  }, config.SCHEDULE_TICK_MS);
  schedTimer.unref();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    answerKey,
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
    logger.info({ port: config.PORT }, 'answerkey service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    clearInterval(schedTimer);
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
