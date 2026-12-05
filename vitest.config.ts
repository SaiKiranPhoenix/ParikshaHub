import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    pool: 'threads',
    maxWorkers: 4,
    include: [
      'packages/@parikshahub/*/test/**/*.test.ts',
      'services/*/test/**/*.test.ts',
      'simulators/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.{ts,tsx}',
      'tools/**/*.test.{ts,mjs}'
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: [
        'packages/@parikshahub/inbox/src/**/*.ts',
        'packages/@parikshahub/idempotency/src/**/*.ts',
        'packages/@parikshahub/marks/src/**/*.ts',
        'packages/@parikshahub/crypto/src/**/*.ts',
        'packages/@parikshahub/outbox/src/**/*.ts'
      ],
      thresholds: {
        'packages/@parikshahub/inbox/src/**/*.ts': { lines: 85, functions: 85 },
        'packages/@parikshahub/outbox/src/**/*.ts': { lines: 75, functions: 75 },
        'packages/@parikshahub/idempotency/src/**/*.ts': { lines: 80, functions: 80 },
        'packages/@parikshahub/marks/src/**/*.ts': { lines: 85, functions: 85 },
        'packages/@parikshahub/crypto/src/**/*.ts': { lines: 85, functions: 85 }
      }
    }
  }
});
