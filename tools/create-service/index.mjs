#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const name = process.argv[2];
const kind = process.argv[3] || 'service'; // service | simulator

if (!name || !/^[a-z][a-z0-9_]*$/.test(name)) {
  console.error('Usage: node tools/create-service/index.mjs <name_snake_case> [service|simulator]');
  process.exit(1);
}

const rootDir = path.resolve(import.meta.dirname, '..', '..');
const folder = kind === 'simulator' ? 'simulators' : 'services';
const dir = path.join(rootDir, folder, name);

if (fs.existsSync(dir)) {
  console.error(`Directory already exists: ${dir}`);
  process.exit(1);
}

fs.mkdirSync(path.join(dir, 'src', 'db'), { recursive: true });
fs.mkdirSync(path.join(dir, 'src', 'routes'), { recursive: true });
fs.mkdirSync(path.join(dir, 'test'), { recursive: true });

const pkgJson = {
  name: `@parikshahub/${name}`,
  version: '0.1.0',
  private: true,
  type: 'module',
  main: 'dist/index.js',
  scripts: {
    build: 'tsc -b',
    dev: 'tsx watch src/index.ts',
    start: 'node dist/index.js',
    test: 'vitest run'
  },
  dependencies: {
    '@parikshahub/clock': 'workspace:*',
    '@parikshahub/config': 'workspace:*',
    '@parikshahub/contracts': 'workspace:*',
    '@parikshahub/db': 'workspace:*',
    '@parikshahub/events': 'workspace:*',
    '@parikshahub/http': 'workspace:*',
    '@parikshahub/ids': 'workspace:*',
    '@parikshahub/inbox': 'workspace:*',
    '@parikshahub/outbox': 'workspace:*',
    '@parikshahub/telemetry': 'workspace:*',
    express: '^5.1.0',
    zod: '^3.24.2'
  },
  devDependencies: {
    '@parikshahub/testkit': 'workspace:*',
    '@types/express': '^5.0.1',
    supertest: '^7.1.0',
    '@types/supertest': '^6.0.3',
    vitest: '^3.1.1'
  }
};

const tsconfig = {
  extends: '../../tsconfig.base.json',
  compilerOptions: {
    outDir: 'dist',
    rootDir: 'src'
  },
  include: ['src/**/*']
};

const configTs = `import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('${name}'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  RABBITMQ_URL: z.string().min(1).optional(),
  REDIS_STATE_URL: z.string().min(1).optional(),
  CONTROL_SVC_URL: z.string().url().optional()
});

export type ServiceConfig = z.infer<typeof EnvSchema>;

export function getConfig(): ServiceConfig {
  return loadConfig(EnvSchema);
}
`;

const dbIndexTs = `import { createDbPool } from '@parikshahub/db';
import type { ServiceConfig } from '../config.js';

export function createServiceDb(config: ServiceConfig) {
  return createDbPool(config.DATABASE_URL);
}
`;

const appTs = `import { createHttpApp } from '@parikshahub/http';
import type { Clock } from '@parikshahub/clock';
import type { Logger } from '@parikshahub/telemetry';

export interface AppDeps {
  serviceName: string;
  clock: Clock;
  logger: Logger;
  isReady: () => Promise<boolean>;
}

export function buildApp(deps: AppDeps) {
  const { app, registerRoutes } = createHttpApp({
    serviceName: deps.serviceName,
    clock: deps.clock,
    logger: deps.logger,
    readinessCheck: deps.isReady
  });

  registerRoutes((router) => {
    router.get('/internal/invariants', (_req, res) => {
      res.json({ service: deps.serviceName, ok: true, checks: [] });
    });
  });

  return app;
}
`;

const indexTs = `import { createLogger } from '@parikshahub/telemetry';
import { SystemClock, RemoteClock } from '@parikshahub/clock';
import { getConfig } from './config.js';
import { createServiceDb } from './db/index.js';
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

  const db = createServiceDb(config);

  const app = buildApp({
    serviceName: config.SERVICE_NAME,
    clock,
    logger,
    isReady: async () => {
      await db.ping();
      return true;
    }
  });

  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'service listening');
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down gracefully');
    if (clock instanceof RemoteClock) {
      clock.stop();
    }
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

void main();
`;

const healthTestTs = `import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { VirtualClock } from '@parikshahub/clock';
import { createLogger } from '@parikshahub/telemetry';
import { buildApp } from '../src/app.js';

describe('${name} health', () => {
  it('responds 200 on /healthz', async () => {
    const app = buildApp({
      serviceName: '${name}',
      clock: new VirtualClock(1_700_000_000_000),
      logger: createLogger({ service: '${name}', level: 'silent' }),
      isReady: async () => true
    });

    const res = await request(app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});
`;

fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n');
fs.writeFileSync(path.join(dir, 'src', 'config.ts'), configTs);
fs.writeFileSync(path.join(dir, 'src', 'db', 'index.ts'), dbIndexTs);
fs.writeFileSync(path.join(dir, 'src', 'db', 'schema.ts'), '// Drizzle schema tables\nexport {};\n');
fs.writeFileSync(path.join(dir, 'src', 'app.ts'), appTs);
fs.writeFileSync(path.join(dir, 'src', 'index.ts'), indexTs);
fs.writeFileSync(path.join(dir, 'test', 'health.test.ts'), healthTestTs);

console.log(`Scaffolded ${folder}/${name}`);
