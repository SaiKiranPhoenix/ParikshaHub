import { z } from 'zod';
import { loadConfig } from '@parikshahub/config';

const EnvSchema = z.object({
  SERVICE_NAME: z.string().default('parikshahub_scanning_svc'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  CONTROL_SVC_URL: z.string().url().optional(),
  RABBITMQ_URL: z.string().min(1).optional(),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(500),
  REVIEW_LEASE_SWEEP_MS: z.coerce.number().int().positive().default(5_000),
  HUB_RATE_CAPACITY: z.coerce.number().int().positive().default(120),
  HUB_RATE_REFILL_PER_SEC: z.coerce.number().positive().default(30),
  MAX_CONCURRENT_SESSIONS_PER_HUB: z.coerce.number().int().positive().default(64),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('ap-south-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional()
});

export type ScanningConfig = z.infer<typeof EnvSchema>;

export function getConfig(): ScanningConfig {
  return loadConfig(EnvSchema);
}
