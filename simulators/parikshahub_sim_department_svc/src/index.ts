import { RemoteClock, SystemClock } from '@parikshahub/clock';
import type { Jwks } from '@parikshahub/crypto';
import { createLogger } from '@parikshahub/telemetry';
import { getConfig } from './config.js';
import { buildApp } from './app.js';
import { DepartmentSimulator } from './simulator.js';

async function main() {
  const config = getConfig();
  const logger = createLogger({ service: config.SERVICE_NAME });
  const clock = config.CONTROL_SVC_URL
    ? new RemoteClock({ controlUrl: config.CONTROL_SVC_URL })
    : new SystemClock();

  if (clock instanceof RemoteClock) {
    await clock.start();
  }

  const deptSvcUrl = process.env.DEPARTMENT_SVC_URL ?? 'http://parikshahub-department-svc:3000';
  const sim = new DepartmentSimulator({
    clock,
    jwksProvider: async () => {
      const res = await fetch(`${deptSvcUrl}/.well-known/jwks.json`);
      return (await res.json()) as Jwks;
    }
  });

  const app = buildApp({ serviceName: config.SERVICE_NAME, sim, logger });
  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'department simulator listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'shutting down');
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
