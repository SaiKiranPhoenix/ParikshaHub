import path from 'node:path';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { HttpPaymentGatewayAdapter } from './gateway.js';
import { PaymentsService } from './service.js';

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

  const reconciler = setInterval(() => {
    void payments.reconcileStaleAttempts(60_000, 'bg-reconciler');
  }, 15_000);
  reconciler.unref();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    payments,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'payments service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    clearInterval(reconciler);
    if (clock instanceof RemoteClock) clock.stop();
    server.close(() => {
      void db.close().then(() => process.exit(0));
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
