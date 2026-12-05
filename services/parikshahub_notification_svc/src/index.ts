import path from 'node:path';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { NotificationService } from './service.js';

async function main() {
  const config = getConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });
  const clock = config.CONTROL_SVC_URL
    ? new RemoteClock({ controlUrl: config.CONTROL_SVC_URL })
    : new SystemClock();

  if (clock instanceof RemoteClock) {
    await clock.start();
  }

  const db = createDbPool(config.DATABASE_URL);
  await runSqlMigrations(db.pool, path.resolve(import.meta.dirname, '..', 'migrations'));

  const notification = new NotificationService({
    clock,
    vendors: {
      sendSms: async (p) => {
        const res = await fetch(`${config.SMS_SIM_URL}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(p)
        });
        if (!res.ok) throw new Error(`SMS error ${String(res.status)}`);
        return (await res.json()) as { vendorRef: string };
      },
      sendWhatsapp: async (p) => {
        const res = await fetch(`${config.WHATSAPP_SIM_URL}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(p)
        });
        if (!res.ok) throw new Error(`WA error ${String(res.status)}`);
        return (await res.json()) as { vendorRef: string };
      },
      sendEmail: (p) => Promise.resolve({ vendorRef: `MAIL_${p.clientRef.slice(0, 8)}` }),
      publishPortalInbox: (p) => Promise.resolve({ vendorRef: `PORTAL_${p.clientRef.slice(0, 8)}` })
    }
  });

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    notification,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'notification service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
    if (clock instanceof RemoteClock) clock.stop();
    server.close(() => {
      void db.close().finally(() => process.exit(0));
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
