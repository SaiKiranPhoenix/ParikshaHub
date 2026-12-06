import path from 'node:path';
import amqplib from 'amqplib';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { ExamConfigWindowDto } from '@parikshahub/contracts';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { EVENTS_EXCHANGE } from '@parikshahub/events';
import { newUuidV7 } from '@parikshahub/ids';
import { AmqpOutboxPublisher, OutboxRelay, PgOutboxBatchRunner } from '@parikshahub/outbox';
import { QueueWorker } from '@parikshahub/queue';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { HttpPaymentGatewayAdapter } from './gateway.js';
import { PaymentsService } from './service.js';
import { PgIdempotencyStore } from './support.js';

const PAYMENTS_EVENTS_QUEUE = 'payments.events';

async function syncInitialExamWindow(
  controlUrl: string,
  payments: PaymentsService,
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
      payments.applyExamConfigWindow(parsed.data);
      logger.info({ objectionCloseAt: parsed.data.objectionCloseAt }, 'Synced objection window from control_svc');
    }
  } catch (err) {
    logger.warn({ err }, 'Could not sync initial exam config in payments_svc');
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

  const gateway = new HttpPaymentGatewayAdapter(config.SIM_PAYMENT_URL, config.PAYMENT_WEBHOOK_SECRET);
  const payments = new PaymentsService({ clock, gateway, pool: db.pool });
  const idempotencyStore = new PgIdempotencyStore(db.pool);

  if (config.CONTROL_SVC_URL) {
    await syncInitialExamWindow(config.CONTROL_SVC_URL, payments, logger);
  }

  let amqpConn: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
  let relay: OutboxRelay | null = null;
  let worker: QueueWorker | null = null;

  if (config.RABBITMQ_URL) {
    try {
      amqpConn = await amqplib.connect(config.RABBITMQ_URL);
      amqpConn.on('error', (err) => {
        logger.error({ err }, 'RabbitMQ connection error in payments_svc');
      });

      const confirmChannel = await amqpConn.createConfirmChannel();
      await confirmChannel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });

      const publisher = new AmqpOutboxPublisher(confirmChannel, EVENTS_EXCHANGE);
      const batchRunner = new PgOutboxBatchRunner(db.pool, publisher, clock);
      relay = new OutboxRelay(batchRunner, {
        pollIntervalMs: config.OUTBOX_POLL_MS,
        onError: (err) => {
          logger.error({ err }, 'payments_svc OutboxRelay tick failed');
        }
      });
      relay.start();

      // Wire fast-return webhook queuing onto RabbitMQ (PAY-05)
      payments.setCallbackQueuePublisher(async (msg) => {
        const envelope = {
          id: newUuidV7(clock.nowMs()),
          type: 'payments.callback.received',
          version: 1,
          occurredAt: clock.nowIso(),
          producer: config.SERVICE_NAME,
          aggregateId: msg.payload.merchantOrderId,
          aggregateVersion: 1,
          correlationId: msg.correlationId,
          causationId: null,
          traceparent: null,
          payload: {
            gatewayEventRowId: msg.eventId,
            callback: msg.payload
          }
        };
        await new Promise<void>((resolve, reject) => {
          confirmChannel.publish(
            EVENTS_EXCHANGE,
            'payments.callback.received',
            Buffer.from(JSON.stringify(envelope), 'utf8'),
            {
              persistent: true,
              contentType: 'application/json',
              correlationId: msg.correlationId
            },
            (err) => {
              if (err) reject(err instanceof Error ? err : new Error(String(err)));
              else resolve();
            }
          );
        });
      });

      const consumerChannel = await amqpConn.createChannel();
      try {
        await consumerChannel.checkQueue(PAYMENTS_EVENTS_QUEUE);
      } catch {
        const ch = await amqpConn.createChannel();
        await ch.assertQueue(PAYMENTS_EVENTS_QUEUE, {
          durable: true,
          arguments: { 'x-queue-type': 'quorum' }
        });
        await ch.close();
      }
      await consumerChannel.bindQueue(
        PAYMENTS_EVENTS_QUEUE,
        EVENTS_EXCHANGE,
        'answerkey.objection.decided.*'
      );
      await consumerChannel.bindQueue(
        PAYMENTS_EVENTS_QUEUE,
        EVENTS_EXCHANGE,
        'payments.callback.*'
      );
      await consumerChannel.bindQueue(
        PAYMENTS_EVENTS_QUEUE,
        EVENTS_EXCHANGE,
        'control.exam-config.published.*'
      );

      worker = new QueueWorker(consumerChannel, {
        queue: PAYMENTS_EVENTS_QUEUE,
        concurrency: 8,
        clock,
        handler: async (payload) => {
          await payments.handleBrokerEvent(payload);
        },
        onError: (err, ctx) => {
          logger.error({ err, ctx }, 'payments_svc worker handler error');
        }
      });
      await worker.start();
      logger.info('payments_svc OutboxRelay and QueueWorker started on RabbitMQ');
    } catch (err) {
      logger.error({ err }, 'Failed to initialize RabbitMQ in payments_svc');
    }
  }

  // Sweeps any raw gateway events stranded during a crash between store & processing
  await payments.processPendingGatewayEvents('startup-sweeper');

  const reconciler = setInterval(() => {
    void payments.processPendingGatewayEvents('bg-gateway-events');
    void payments.reconcileStaleAttempts(60_000, 'bg-reconciler');
  }, config.RECONCILE_INTERVAL_MS);
  reconciler.unref();

  const refundWorker = setInterval(() => {
    void payments.processPendingRefunds('bg-refund-worker');
  }, config.REFUND_INTERVAL_MS);
  refundWorker.unref();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    payments,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    },
    idempotencyStore,
    getOutboxMetrics: () =>
      relay?.getMetrics() ?? { publishedTotal: 0, failedTotal: 0, pendingCount: 0, maxLagSeconds: 0 },
    getWorkerMetrics: () =>
      worker?.getMetrics() ?? { processedTotal: 0, retriedTotal: 0, dlqTotal: 0, inFlight: 0, paused: false }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'payments service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    clearInterval(reconciler);
    clearInterval(refundWorker);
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
