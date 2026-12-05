import { RemoteClock, SystemClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { PaymentSimulator } from './simulator.js';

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

  const sim = new PaymentSimulator({
    clock,
    webhookSecret: config.PAYMENT_WEBHOOK_SECRET
  });

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    sim,
    logger
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'payment simulator listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    if (clock instanceof RemoteClock) clock.stop();
    server.close(() => process.exit(0));
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

void main();
