import path from 'node:path';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { AttendanceService } from './service.js';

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

  const attendance = new AttendanceService({ clock });
  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    attendance,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'attendance service listening');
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
