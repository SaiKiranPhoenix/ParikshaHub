import path from 'node:path';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { ObjectStorage } from '@parikshahub/storage';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { RegistrationService } from './service.js';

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

  const registration = new RegistrationService({ clock, pool: db.pool, storage });

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    registration,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'registration service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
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
