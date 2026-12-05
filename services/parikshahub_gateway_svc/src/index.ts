import { Redis } from 'ioredis';
import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';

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

  const redisState = config.REDIS_STATE_URL ? new Redis(config.REDIS_STATE_URL) : undefined;

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    clock,
    logger,
    jwtIssuer: config.JWT_ISSUER,
    jwtAudience: config.JWT_AUDIENCE,
    hubTokenSalt: config.HUB_SHARED_TOKEN_SALT,
    redisState,
    slowRequestMs: config.SLOW_REQUEST_MS,
    accessLogSampleRate: config.ACCESS_LOG_SAMPLE_RATE,
    upstreams: {
      identity: config.IDENTITY_SVC_URL,
      control: config.CONTROL_SVC_URL,
      registration: config.REGISTRATION_SVC_URL,
      payments: config.PAYMENTS_SVC_URL,
      allocation: config.ALLOCATION_SVC_URL,
      admitcard: config.ADMITCARD_SVC_URL,
      scanning: config.SCANNING_SVC_URL,
      attendance: config.ATTENDANCE_SVC_URL,
      answerkey: config.ANSWERKEY_SVC_URL,
      scoring: config.SCORING_SVC_URL,
      merit: config.MERIT_SVC_URL,
      results: config.RESULTS_SVC_URL,
      notification: config.NOTIFICATION_SVC_URL,
      department: config.DEPARTMENT_SVC_URL,
      query: config.QUERY_SVC_URL,
      audit: config.AUDIT_SVC_URL
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'gateway service listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    if (clock instanceof RemoteClock) clock.stop();
    server.close(() => {
      void (redisState ? redisState.quit() : Promise.resolve()).then(() => process.exit(0));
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
