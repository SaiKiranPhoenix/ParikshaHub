import path from 'node:path';
import { Redis } from 'ioredis';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { ControlService } from './service.js';

async function main() {
  const config = getConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });
  const db = createDbPool(config.DATABASE_URL);
  await runSqlMigrations(db.pool, path.resolve(import.meta.dirname, '..', 'migrations'));

  const redisState = config.REDIS_STATE_URL ? new Redis(config.REDIS_STATE_URL) : undefined;
  const control = new ControlService({
    allowVirtualClock: config.ALLOW_VIRTUAL_CLOCK,
    pool: db.pool,
    redisState
  });
  await control.initFromRedis();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    control,
    logger,
    isReady: async () => {
      await db.ping();
      if (redisState) await redisState.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'control service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    server.close(() => {
      void Promise.all([db.close(), redisState?.quit()]).then(() => process.exit(0));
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
