import path from 'node:path';
import { Redis } from 'ioredis';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createDbPool, runSqlMigrations } from '@parikshahub/db';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { IdentityService } from './service.js';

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
  const redisState = config.REDIS_STATE_URL ? new Redis(config.REDIS_STATE_URL) : undefined;

  const identity = new IdentityService({
    clock,
    jwtIssuer: config.JWT_ISSUER,
    jwtAudience: config.JWT_AUDIENCE,
    otpDevEcho: config.OTP_DEV_ECHO,
    hubTokenSalt: config.HUB_SHARED_TOKEN_SALT,
    pool: db.pool,
    redisState
  });
  await identity.seedDemoAccounts();

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    identity,
    logger,
    isReady: async () => {
      await db.ping();
      if (redisState) await redisState.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'identity service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    if (clock instanceof RemoteClock) clock.stop();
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
